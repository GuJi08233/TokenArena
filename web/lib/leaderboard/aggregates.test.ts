import { describe, expect, it, vi } from "vitest";
import { getLeaderboardEligibleSourceFilter } from "@/lib/usage/sources";
import {
  ageAllLeaderboardSnapshots,
  collectAffectedLeaderboardDates,
  findExistingSessionStartDates,
  invalidateLeaderboardSnapshots,
  recomputeLeaderboardUserDays,
} from "./aggregates";

const mocks = vi.hoisted(() => ({
  prisma: {
    usageSession: {
      findMany: vi.fn(),
    },
    usageBucket: {
      findMany: vi.fn(),
    },
    leaderboardUserDay: {
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
    leaderboardSnapshot: {
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

describe("collectAffectedLeaderboardDates", () => {
  it("deduplicates and sorts bucket, session, and previous session dates by Shanghai day", () => {
    const dates = collectAffectedLeaderboardDates({
      bucketStarts: ["2026-03-28T02:00:00.000Z", "2026-03-28T18:00:00.000Z"],
      sessionStarts: ["2026-03-29T01:00:00.000Z"],
      existingSessionStarts: ["2026-03-27T23:59:59.000Z"],
    });

    expect(dates.map((value) => value.toISOString())).toEqual([
      "2026-03-27T16:00:00.000Z",
      "2026-03-28T16:00:00.000Z",
    ]);
  });
});

describe("findExistingSessionStartDates", () => {
  it("returns an empty array when sessions list is empty", async () => {
    const db = {
      usageSession: { findMany: vi.fn() },
    };

    const result = await findExistingSessionStartDates(db, {
      userId: "user-1",
      deviceId: "device-1",
      sessions: [],
    });

    expect(result).toEqual([]);
    expect(db.usageSession.findMany).not.toHaveBeenCalled();
  });

  it("returns each session's original source and start date", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        source: "claude",
        firstMessageAt: new Date("2026-03-28T02:00:00.000Z"),
      },
      {
        source: "claude",
        firstMessageAt: new Date("2026-03-29T10:00:00.000Z"),
      },
    ]);
    const db = {
      usageSession: { findMany },
    };

    const result = await findExistingSessionStartDates(db, {
      userId: "user-1",
      deviceId: "device-1",
      sessions: [
        { source: "claude", sessionHash: "abc123" },
        { source: "claude", sessionHash: "def456" },
      ],
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        deviceId: "device-1",
        OR: [
          { source: "claude", sessionHash: "abc123" },
          { source: "claude", sessionHash: "def456" },
        ],
      },
      select: {
        source: true,
        sessionHash: true,
        firstMessageAt: true,
        lastMessageAt: true,
        activeSeconds: true,
        messageCount: true,
        outputTokens: true,
        reasoningTokens: true,
        totalTokens: true,
      },
    });
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      source: "claude",
      firstMessageAt: new Date("2026-03-28T02:00:00.000Z"),
    });
    expect(result[1].firstMessageAt).toEqual(
      new Date("2026-03-29T10:00:00.000Z"),
    );
  });
});

describe("invalidateLeaderboardSnapshots", () => {
  // 2026-03-25 is a Wednesday, so the week window opens on the 23rd.
  const now = new Date("2026-03-25T06:00:00.000Z");
  // TTL (5min) minus the min lifetime (30s) before `now`.
  const staleGeneratedAt = new Date("2026-03-25T05:55:30.000Z");

  function createDb() {
    const $executeRaw = vi.fn().mockResolvedValue(0);
    return {
      db: { $executeRaw },
      $executeRaw,
    };
  }

  function lastSql($executeRaw: ReturnType<typeof vi.fn>) {
    const [statement] = $executeRaw.mock.calls.at(-1) ?? [];
    return statement as { sql: string; values: unknown[] };
  }

  it("ages only the periods whose window covers the changed day with deterministic ORDER BY id locking", async () => {
    const { db, $executeRaw } = createDb();

    await invalidateLeaderboardSnapshots(db, {
      dates: [new Date("2026-03-25T04:00:00.000Z")],
      now,
    });

    expect($executeRaw).toHaveBeenCalledOnce();
    const stmt = lastSql($executeRaw);
    expect(stmt.sql).toContain('UPDATE "leaderboard_snapshot"');
    expect(stmt.sql).toContain('ORDER BY "id" ASC');
    expect(stmt.sql).toContain("FOR UPDATE");
    expect(stmt.sql).toContain('"LeaderboardSnapshotPeriod"');
    expect(stmt.values).toEqual(
      expect.arrayContaining([
        "day",
        "week",
        "month",
        "all_time",
        staleGeneratedAt.toISOString(),
        now.toISOString(),
      ]),
    );
  });

  it("leaves the bounded periods alone when a sync only backfills history", async () => {
    const { db, $executeRaw } = createDb();

    await invalidateLeaderboardSnapshots(db, {
      dates: [new Date("2024-01-05T04:00:00.000Z")],
      now,
    });

    const stmt = lastSql($executeRaw);
    expect(stmt.values).toContain("all_time");
    expect(stmt.values).not.toContain("day");
    expect(stmt.values).not.toContain("week");
    expect(stmt.values).not.toContain("month");
  });

  it("does not touch snapshots when nothing changed", async () => {
    const { db, $executeRaw } = createDb();

    await invalidateLeaderboardSnapshots(db, { dates: [], now });

    expect($executeRaw).not.toHaveBeenCalled();
  });

  it("never ages a snapshot that is already past the stale mark", async () => {
    const { db, $executeRaw } = createDb();

    await invalidateLeaderboardSnapshots(db, {
      dates: [new Date("2026-03-25T04:00:00.000Z")],
      now,
    });

    const stmt = lastSql($executeRaw);
    expect(stmt.sql).toContain('"generatedAt" >');
    expect(stmt.values).toContain(staleGeneratedAt.toISOString());
  });
});

describe("ageAllLeaderboardSnapshots", () => {
  it("ages every snapshot in deterministic ORDER BY id lock order", async () => {
    const $executeRaw = vi.fn().mockResolvedValue(0);
    const now = new Date("2026-03-25T06:00:00.000Z");
    // TTL (5min) minus the min lifetime (30s) before `now`.
    const staleGeneratedAt = new Date("2026-03-25T05:55:30.000Z");

    await ageAllLeaderboardSnapshots({ $executeRaw }, now);

    expect($executeRaw).toHaveBeenCalledOnce();
    const [stmt] = $executeRaw.mock.calls[0] as [
      { sql: string; values: unknown[] },
    ];
    expect(stmt.sql).toContain('UPDATE "leaderboard_snapshot"');
    expect(stmt.sql).toContain('ORDER BY "id" ASC');
    expect(stmt.sql).toContain("FOR UPDATE");
    expect(stmt.sql).toContain('"generatedAt" >');
    expect(stmt.values).toEqual(
      expect.arrayContaining([
        staleGeneratedAt.toISOString(),
        now.toISOString(),
      ]),
    );
  });
});

describe("recomputeLeaderboardUserDays", () => {
  function createMockDb(overrides: Record<string, unknown> = {}) {
    return {
      $executeRaw: vi.fn().mockResolvedValue(0),
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([]),
        ...((overrides.usageBucket as Record<string, unknown>) ?? {}),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([]),
        ...((overrides.usageSession as Record<string, unknown>) ?? {}),
      },
      leaderboardModelDay: { deleteMany: vi.fn(), createMany: vi.fn() },
      leaderboardUserDay: {
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        ...((overrides.leaderboardUserDay as Record<string, unknown>) ?? {}),
      },
    };
  }

  function rawUpsert(db: ReturnType<typeof createMockDb>) {
    const [statement] = db.$executeRaw.mock.calls[0] ?? [];
    return statement as { sql: string; values: unknown[] };
  }

  it("returns early when dates array is empty", async () => {
    const db = createMockDb();

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [],
    });

    expect(db.usageBucket.findMany).not.toHaveBeenCalled();
    expect(db.usageSession.findMany).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it("accumulates buckets and sessions into one bulk leaderboard_user_day upsert", async () => {
    const bucketStart = new Date("2026-03-28T00:00:00.000Z");
    const firstMessageAt = new Date("2026-03-28T05:00:00.000Z");

    const db = createMockDb({
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([
          {
            bucketStart,
            inputTokens: BigInt(1000),
            outputTokens: BigInt(500),
            reasoningTokens: BigInt(200),
            cachedTokens: BigInt(100),
            cacheCreationTokens: BigInt(0),
            totalTokens: BigInt(1800),
          },
        ]),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([
          {
            firstMessageAt,
            activeSeconds: 120,
            messageCount: 10,
            userMessageCount: 5,
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [bucketStart],
    });

    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.leaderboardUserDay.deleteMany).not.toHaveBeenCalled();
    const stmt = rawUpsert(db);
    expect(stmt.sql).toContain('INSERT INTO "leaderboard_user_day"');
    expect(stmt.sql).toContain('ON CONFLICT ("userId", "statDate") DO UPDATE');
    expect(stmt.values).toEqual(
      expect.arrayContaining([
        "user-1",
        "2026-03-27T16:00:00.000Z",
        BigInt(1000),
        BigInt(500),
        BigInt(200),
        BigInt(100),
        BigInt(1800),
        120,
        1,
        10,
        5,
      ]),
    );
  });

  it("preserves full 64-bit BigInt token precision above Number.MAX_SAFE_INTEGER", async () => {
    const bucketStart = new Date("2026-03-28T00:00:00.000Z");
    const bigA = BigInt("9007199254740993"); // MAX_SAFE_INTEGER + 2
    const bigB = BigInt("2");

    const db = createMockDb({
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([
          {
            bucketStart,
            inputTokens: bigA,
            outputTokens: BigInt(0),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(0),
            cacheCreationTokens: BigInt(0),
            totalTokens: bigA,
          },
          {
            bucketStart,
            inputTokens: bigB,
            outputTokens: BigInt(0),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(0),
            cacheCreationTokens: BigInt(0),
            totalTokens: bigB,
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [bucketStart],
    });

    const stmt = rawUpsert(db);
    expect(stmt.values).toContain(BigInt("9007199254740995"));
  });

  it("deduplicates cross-device sessions by (source, sessionHash) and merges concurrent activeSeconds capped at 24h", async () => {
    const day = new Date("2026-12-07T02:00:00.000Z");
    const db = createMockDb({
      usageSession: {
        findMany: vi.fn().mockResolvedValue([
          // Duplicate session uploaded from two devices: should count once (richest copy).
          {
            source: "opencode",
            sessionHash: "dup-hash",
            firstMessageAt: new Date("2026-12-07T02:00:00.000Z"),
            lastMessageAt: new Date("2026-12-07T03:00:00.000Z"),
            activeSeconds: 1800,
            totalTokens: BigInt(10_000),
            messageCount: 10,
            userMessageCount: 4,
          },
          {
            source: "opencode",
            sessionHash: "dup-hash",
            firstMessageAt: new Date("2026-12-07T02:00:00.000Z"),
            lastMessageAt: new Date("2026-12-07T03:00:00.000Z"),
            activeSeconds: 2400,
            totalTokens: BigInt(50_000),
            messageCount: 20,
            userMessageCount: 8,
          },
          // Concurrent overlapping session in the exact same 02:00-03:00 window.
          {
            source: "codex",
            sessionHash: "concurrent-hash",
            firstMessageAt: new Date("2026-12-07T02:00:00.000Z"),
            lastMessageAt: new Date("2026-12-07T03:00:00.000Z"),
            activeSeconds: 2400,
            totalTokens: BigInt(30_000),
            messageCount: 12,
            userMessageCount: 5,
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [day],
    });

    const stmt = rawUpsert(db);
    // 2 unique sessions (not 3), messages = 20 + 12 = 32, userMessages = 8 + 5 = 13,
    // and merged activeSeconds = min(2400 + 2400, 3600) = 3600.
    expect(stmt.values).toEqual(expect.arrayContaining([3600, 2, 32, 13]));
  });

  it("deduplicates exact cross-device bucket copies so container/migration re-uploads count once", async () => {
    const day = new Date("2026-12-09T05:30:00.000Z");
    const db = createMockDb({
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([
          {
            deviceId: "localhost-7e3c72e1",
            source: "dsh",
            model: "gpt-6-luna",
            bucketStart: day,
            inputTokens: BigInt(396),
            outputTokens: BigInt(12_932),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(80_223_194),
            cacheCreationTokens: BigInt(60_879),
            totalTokens: BigInt(80_297_401),
          },
          {
            deviceId: "localhost-c82d56c5",
            source: "dsh",
            model: "gpt-6-luna",
            bucketStart: day,
            inputTokens: BigInt(396),
            outputTokens: BigInt(12_932),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(80_223_194),
            cacheCreationTokens: BigInt(60_879),
            totalTokens: BigInt(80_297_401),
          },
          {
            deviceId: "aventurine",
            source: "dsh",
            model: "rina-codex/gpt-6-luna",
            bucketStart: day,
            inputTokens: BigInt(1_000),
            outputTokens: BigInt(5_000),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(10_000_000),
            cacheCreationTokens: BigInt(4_000),
            totalTokens: BigInt(10_010_000),
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [day],
    });

    const stmt = rawUpsert(db);
    expect(db.leaderboardModelDay.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          model: "gpt-6-luna",
          totalTokens: BigInt(80_297_401),
          normalBucketCount: 0,
        }),
        expect.objectContaining({
          model: "rina-codex/gpt-6-luna",
          totalTokens: BigInt(10_010_000),
          normalBucketCount: 1,
        }),
      ],
    });
    // 80,297,401 (counted once, not twice) + 10,010,000 = 90,307,401
    expect(stmt.values).toContain(BigInt(90_307_401));
    expect(stmt.values).not.toContain(BigInt(170_604_802));
  });

  it("uses one bulk deleteMany for all zeroed dates and one bulk upsert for active dates", async () => {
    const dateWithData = new Date("2026-03-28T00:00:00.000Z");
    const dateWithoutData1 = new Date("2026-03-29T00:00:00.000Z");
    const dateWithoutData2 = new Date("2026-03-30T00:00:00.000Z");

    const db = createMockDb({
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([
          {
            bucketStart: dateWithData,
            inputTokens: BigInt(500),
            outputTokens: BigInt(200),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(0),
            cacheCreationTokens: BigInt(0),
            totalTokens: BigInt(700),
          },
        ]),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([
          {
            firstMessageAt: dateWithData,
            activeSeconds: 60,
            messageCount: 5,
            userMessageCount: 3,
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [dateWithData, dateWithoutData1, dateWithoutData2],
    });

    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.leaderboardUserDay.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.leaderboardUserDay.deleteMany).toHaveBeenCalledWith({
      where: {
        userId: "user-1",
        statDate: {
          in: [
            new Date("2026-03-28T16:00:00.000Z"),
            new Date("2026-03-29T16:00:00.000Z"),
          ],
        },
      },
    });
  });

  it("reads only affected days when their dates are far apart and deduplicates duplicate Shanghai dates", async () => {
    const older = new Date("2024-01-01T16:00:00.000Z");
    const newer = new Date("2026-09-22T16:00:00.000Z");
    const newerSameDay = new Date("2026-09-22T20:00:00.000Z");
    const db = createMockDb({
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([
          {
            bucketStart: older,
            inputTokens: BigInt(1),
            outputTokens: BigInt(0),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(0),
            cacheCreationTokens: BigInt(0),
            totalTokens: BigInt(1),
          },
        ]),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([
          {
            firstMessageAt: newer,
            activeSeconds: 10,
            messageCount: 2,
            userMessageCount: 1,
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [newer, newerSameDay, older],
    });

    const ranges = [
      { gte: older, lt: new Date("2024-01-02T16:00:00.000Z") },
      { gte: newer, lt: new Date("2026-09-23T16:00:00.000Z") },
    ];
    const eligibleFilter = getLeaderboardEligibleSourceFilter();
    expect(eligibleFilter.in).not.toContain("muse");
    expect(db.usageBucket.findMany.mock.calls[0][0].where).toEqual({
      userId: "user-1",
      source: eligibleFilter,
      OR: ranges.map((range) => ({ bucketStart: range })),
    });
    expect(db.usageSession.findMany.mock.calls[0][0].where).toEqual({
      userId: "user-1",
      source: eligibleFilter,
      OR: ranges.map((range) => ({ firstMessageAt: range })),
    });
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    const stmt = rawUpsert(db);
    // Both days land in a single bulk VALUES clause with no duplicate statDate.
    expect(stmt.values.filter((v) => v === newer.toISOString())).toHaveLength(
      1,
    );
    expect(stmt.values.filter((v) => v === older.toISOString())).toHaveLength(
      1,
    );
  });

  it("handles multi-date scenario with one bulk upsert and one bulk deleteMany", async () => {
    const day1 = new Date("2026-03-27T16:00:00.000Z");
    const day2 = new Date("2026-03-28T16:00:00.000Z");
    const day3 = new Date("2026-03-29T16:00:00.000Z");

    const db = createMockDb({
      usageBucket: {
        findMany: vi.fn().mockResolvedValue([
          {
            bucketStart: day1,
            inputTokens: BigInt(100),
            outputTokens: BigInt(50),
            reasoningTokens: BigInt(0),
            cachedTokens: BigInt(0),
            cacheCreationTokens: BigInt(0),
            totalTokens: BigInt(150),
          },
          {
            bucketStart: day2,
            inputTokens: BigInt(200),
            outputTokens: BigInt(100),
            reasoningTokens: BigInt(10),
            cachedTokens: BigInt(5),
            cacheCreationTokens: BigInt(0),
            totalTokens: BigInt(315),
          },
        ]),
      },
      usageSession: {
        findMany: vi.fn().mockResolvedValue([
          {
            firstMessageAt: day1,
            activeSeconds: 30,
            messageCount: 3,
            userMessageCount: 2,
          },
          {
            firstMessageAt: day2,
            activeSeconds: 60,
            messageCount: 8,
            userMessageCount: 4,
          },
        ]),
      },
    });

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [day1, day2, day3],
    });

    // day1 and day2 land in one bulk SQL upsert; day3 in one bulk deleteMany.
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.leaderboardUserDay.deleteMany).toHaveBeenCalledTimes(1);
    expect(db.usageBucket.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "user-1",
          source: getLeaderboardEligibleSourceFilter(),
        }),
      }),
    );
    expect(db.usageSession.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "user-1",
          source: getLeaderboardEligibleSourceFilter(),
        }),
      }),
    );
  });

  it("filters out buckets and sessions covered by active leaderboard exclusions", async () => {
    const excludedStart = new Date("2026-03-28T02:00:00.000Z");
    const keptStart = new Date("2026-03-28T06:00:00.000Z");

    const db = {
      ...createMockDb({
        usageBucket: {
          findMany: vi.fn().mockResolvedValue([
            {
              source: "codex",
              bucketStart: excludedStart,
              inputTokens: BigInt(9_000_000),
              outputTokens: BigInt(1_000_000),
              reasoningTokens: BigInt(0),
              cachedTokens: BigInt(0),
              cacheCreationTokens: BigInt(0),
              totalTokens: BigInt(10_000_000),
            },
            {
              source: "claude",
              bucketStart: keptStart,
              inputTokens: BigInt(500),
              outputTokens: BigInt(200),
              reasoningTokens: BigInt(0),
              cachedTokens: BigInt(0),
              cacheCreationTokens: BigInt(0),
              totalTokens: BigInt(700),
            },
          ]),
        },
        usageSession: {
          findMany: vi.fn().mockResolvedValue([
            {
              source: "codex",
              sessionHash: "excluded-sess",
              firstMessageAt: excludedStart,
              lastMessageAt: excludedStart,
              activeSeconds: 3600,
              totalTokens: BigInt(10_000_000),
              messageCount: 100,
              userMessageCount: 50,
            },
            {
              source: "claude",
              sessionHash: "kept-sess",
              firstMessageAt: keptStart,
              lastMessageAt: new Date("2026-03-28T06:05:00.000Z"),
              activeSeconds: 120,
              totalTokens: BigInt(700),
              messageCount: 6,
              userMessageCount: 3,
            },
          ]),
        },
      }),
      leaderboardExclusion: {
        findMany: vi.fn().mockResolvedValue([
          {
            userId: "user-1",
            source: "codex",
            windowStart: new Date("2026-03-28T01:00:00.000Z"),
            windowEnd: new Date("2026-03-28T03:00:00.000Z"),
            active: true,
          },
        ]),
      },
    };

    await recomputeLeaderboardUserDays(db, {
      userId: "user-1",
      dates: [excludedStart],
    });

    const stmt = rawUpsert(db);
    expect(stmt.values).toEqual(
      expect.arrayContaining([
        BigInt(500),
        BigInt(200),
        BigInt(700),
        120,
        1,
        6,
        3,
      ]),
    );
    expect(stmt.values).not.toContain(BigInt(10_000_000));
  });
});
