import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getPricingCatalog: vi.fn(),
  resolveOfficialPricingMatch: vi.fn(),
  estimateCostUsd: vi.fn(),
  getArenaSummaryForProfile: vi.fn(),
  prisma: {
    user: { findUnique: vi.fn() },
    leaderboardUserDay: { findMany: vi.fn() },
    leaderboardModelDay: { findMany: vi.fn() },
    achievementAward: { findMany: vi.fn() },
    userAchievement: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));
vi.mock("@/lib/pricing/catalog", () => ({
  getPricingCatalog: mocks.getPricingCatalog,
}));
vi.mock("@/lib/pricing/resolve", () => ({
  resolveOfficialPricingMatch: mocks.resolveOfficialPricingMatch,
  estimateCostUsd: mocks.estimateCostUsd,
}));
vi.mock("@/lib/achievements/queries", () => ({
  getArenaSummaryForProfile: mocks.getArenaSummaryForProfile,
}));

import {
  annualCardSvgCache,
  annualCardSvgIpRateLimiter,
  getAnnualSummaryForUser,
  getPublicAnnualSummaryByUsername,
  resetAnnualCardSvgGuards,
} from "./queries";

const NOW = new Date("2026-12-30T04:00:00.000Z"); // 2026-12-30 12:00 Asia/Shanghai

function makeUser(
  overrides: Partial<{
    id: string;
    username: string;
    name: string | null;
    image: string | null;
    publicProfileEnabled: boolean;
    bio: string | null;
  }> = {},
) {
  return {
    id: overrides.id ?? "user-alice",
    username: overrides.username ?? "alice",
    name: overrides.name ?? "Alice",
    image: overrides.image ?? "https://example.com/a.png",
    usagePreference: {
      bio: overrides.bio ?? "Builder",
      publicProfileEnabled: overrides.publicProfileEnabled ?? true,
    },
  };
}

function sqlText(query: unknown): string {
  if (query && typeof query === "object" && "strings" in query) {
    return (query as { strings: string[] }).strings.join(" ");
  }
  return String(query);
}

describe("annual summary queries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetAnnualCardSvgGuards();
    mocks.prisma.user.findUnique.mockResolvedValue(makeUser());
    mocks.prisma.leaderboardUserDay.findMany.mockResolvedValue([]);
    mocks.prisma.leaderboardModelDay.findMany.mockResolvedValue([]);
    mocks.prisma.achievementAward.findMany.mockResolvedValue([]);
    mocks.prisma.userAchievement.findMany.mockResolvedValue([]);
    mocks.getPricingCatalog.mockResolvedValue({ providers: [] });
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
    mocks.getArenaSummaryForProfile.mockResolvedValue({
      score: 1850,
      level: 5,
      totalActiveDays: 42,
    });
    mocks.prisma.$queryRaw.mockImplementation(async (query: unknown) => {
      const text = sqlText(query);
      if (text.includes("SELECT DISTINCT EXTRACT(YEAR")) {
        return [{ year: 2026 }, { year: 2025 }];
      }
      if (text.includes('FROM "UsageBucket"')) {
        return [];
      }
      if (text.includes("ROW_NUMBER() OVER")) {
        return [{ rank: null, totalRankedUsers: BigInt(0) }];
      }
      return [];
    });
  });

  it("returns null for out-of-range years or missing users before querying rollups", async () => {
    expect(
      await getAnnualSummaryForUser({
        userId: "user-alice",
        year: 2023,
        now: NOW,
      }),
    ).toBeNull();
    expect(
      await getAnnualSummaryForUser({
        userId: "user-alice",
        year: 2027,
        now: NOW,
      }),
    ).toBeNull();
    expect(mocks.prisma.user.findUnique).not.toHaveBeenCalled();

    mocks.prisma.user.findUnique.mockResolvedValue(null);
    expect(
      await getAnnualSummaryForUser({
        userId: "missing",
        year: 2026,
        now: NOW,
      }),
    ).toBeNull();
  });

  it("aggregates full annual summary with pricing, streaks, heatmap, top lists, rhythm, ranking, and achievements", async () => {
    // Shanghai dates:
    // 2026-03-10 -> 2026-03-09T16:00:00.000Z
    // 2026-03-11 -> 2026-03-10T16:00:00.000Z
    // 2026-12-29 -> 2026-12-28T16:00:00.000Z
    // 2026-12-30 -> 2026-12-29T16:00:00.000Z
    mocks.prisma.leaderboardUserDay.findMany.mockResolvedValue([
      {
        statDate: new Date("2026-03-09T16:00:00.000Z"),
        inputTokens: BigInt(1_000_000),
        outputTokens: BigInt(500_000),
        reasoningTokens: BigInt(1_500_000),
        cachedTokens: BigInt(2_000_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(5_000_000),
        activeSeconds: 3600,
        sessions: 4,
        messages: 60,
        userMessages: 20,
      },
      {
        statDate: new Date("2026-03-10T16:00:00.000Z"),
        inputTokens: BigInt(1_000_000),
        outputTokens: BigInt(500_000),
        reasoningTokens: BigInt(1_500_000),
        cachedTokens: BigInt(2_000_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(5_000_000),
        activeSeconds: 7200, // tie on totalTokens broken by higher activeSeconds
        sessions: 6,
        messages: 80,
        userMessages: 30,
      },
      {
        statDate: new Date("2026-12-28T16:00:00.000Z"),
        inputTokens: BigInt(500_000),
        outputTokens: BigInt(200_000),
        reasoningTokens: BigInt(300_000),
        cachedTokens: BigInt(1_000_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(2_000_000),
        activeSeconds: 1800,
        sessions: 2,
        messages: 20,
        userMessages: 10,
      },
      {
        statDate: new Date("2026-12-29T16:00:00.000Z"),
        inputTokens: BigInt(500_000),
        outputTokens: BigInt(200_000),
        reasoningTokens: BigInt(300_000),
        cachedTokens: BigInt(1_000_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(2_000_000),
        activeSeconds: 1800,
        sessions: 2,
        messages: 20,
        userMessages: 10,
      },
    ]);

    mocks.prisma.leaderboardModelDay.findMany.mockResolvedValue([
      {
        statDate: new Date("2026-03-09T16:00:00.000Z"),
        source: "claude-code",
        model: "claude-sonnet-4",
        inputTokens: BigInt(1_000_000),
        outputTokens: BigInt(500_000),
        reasoningTokens: BigInt(1_500_000),
        cachedTokens: BigInt(2_000_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(5_000_000),
      },
      {
        statDate: new Date("2026-03-10T16:00:00.000Z"),
        source: "snow-app",
        model: "claude-sonnet-4",
        inputTokens: BigInt(600_000),
        outputTokens: BigInt(300_000),
        reasoningTokens: BigInt(900_000),
        cachedTokens: BigInt(1_200_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(3_000_000),
      },
      {
        statDate: new Date("2026-03-10T16:00:00.000Z"),
        source: "snow",
        model: "unpriced-custom-model",
        inputTokens: BigInt(400_000),
        outputTokens: BigInt(200_000),
        reasoningTokens: BigInt(600_000),
        cachedTokens: BigInt(800_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(2_000_000),
      },
      {
        statDate: new Date("2026-12-28T16:00:00.000Z"),
        source: "codex",
        model: "gpt-5",
        inputTokens: BigInt(1_000_000),
        outputTokens: BigInt(400_000),
        reasoningTokens: BigInt(600_000),
        cachedTokens: BigInt(2_000_000),
        cacheCreationTokens: BigInt(0),
        totalTokens: BigInt(4_000_000),
      },
    ]);

    mocks.resolveOfficialPricingMatch.mockImplementation((_catalog, model) => {
      if (model === "claude-sonnet-4") {
        return { cost: { input: 3, output: 15 } };
      }
      if (model === "gpt-5") {
        return { cost: { input: 2, output: 10 } };
      }
      return null;
    });
    mocks.estimateCostUsd.mockImplementation((usage, cost) => {
      if (!cost) return null;
      return {
        totalUsd: (usage.inputTokens / 1_000_000) * cost.input,
      };
    });

    mocks.prisma.$queryRaw.mockImplementation(async (query: unknown) => {
      const text = sqlText(query);
      if (text.includes("SELECT DISTINCT EXTRACT(YEAR")) {
        return [{ year: 2026 }, { year: 2025 }, { year: 2022 }]; // 2022 filtered out
      }
      if (text.includes('FROM "UsageBucket"')) {
        return [
          { hour: 23, isWeekend: true, totalTokens: BigInt(6_000_000) },
          { hour: 14, isWeekend: false, totalTokens: BigInt(8_000_000) },
        ];
      }
      if (text.includes("ROW_NUMBER() OVER")) {
        return [{ rank: BigInt(5), totalRankedUsers: BigInt(200) }];
      }
      return [];
    });

    mocks.prisma.achievementAward.findMany.mockResolvedValue([
      { code: "first_sync", awardedAt: new Date("2026-03-10T01:00:00.000Z") },
      { code: "streak_30", awardedAt: new Date("2026-05-01T01:00:00.000Z") },
      {
        code: "active_days_365",
        awardedAt: new Date("2026-12-01T01:00:00.000Z"),
      },
      { code: "streak_7", awardedAt: new Date("2026-04-01T01:00:00.000Z") },
      {
        code: "active_days_100",
        awardedAt: new Date("2026-09-01T01:00:00.000Z"),
      },
      {
        code: "unknown_future_code",
        awardedAt: new Date("2026-10-01T01:00:00.000Z"),
      },
    ]);
    mocks.prisma.userAchievement.findMany.mockResolvedValue([
      {
        code: "sessions_100k",
        firstAwardedAt: new Date("2026-11-01T01:00:00.000Z"),
        lastAwardedAt: new Date("2026-11-02T01:00:00.000Z"),
      },
      {
        code: "streak_3",
        firstAwardedAt: new Date("2026-03-12T01:00:00.000Z"),
        lastAwardedAt: null,
      },
    ]);

    const summary = await getAnnualSummaryForUser({
      userId: "user-alice",
      year: 2026,
      now: NOW,
    });

    expect(summary).not.toBeNull();
    if (!summary) return;

    expect(summary.year).toBe(2026);
    expect(summary.hasData).toBe(true);
    expect(summary.isYearInProgress).toBe(true);
    expect(summary.totalDaysInYear).toBe(365);
    expect(summary.elapsedDays).toBe(364);
    expect(summary.availableYears).toEqual([2026, 2025]);

    expect(summary.totals.totalTokens).toBe(14_000_000);
    expect(summary.totals.reasoningTokens).toBe(3_600_000);
    expect(summary.totals.activeDays).toBe(4);
    expect(summary.totals.totalSessions).toBe(14);
    expect(summary.totals.totalMessages).toBe(180);
    expect(summary.totals.totalUserMessages).toBe(70);
    // claude-sonnet-4: (1.0 + 0.6)*3 = 4.8; gpt-5: 1.0*2 = 2.0 -> 6.8
    expect(summary.totals.estimatedCostUsd).toBeCloseTo(6.8, 6);
    // cached = 6M, input = 3M -> cacheHitRate = 6/9
    expect(summary.totals.cacheHitRate).toBeCloseTo(6 / 9, 6);
    expect(summary.totals.reasoningShare).toBeCloseTo(3.6 / 14, 6);
    // reasoningShare = 25.7% >= 18% -> deep_thinker
    expect(summary.persona).toBe("deep_thinker");

    // Peak day tie-break by activeSeconds picks 2026-03-11
    expect(summary.peakDay).toEqual({
      date: "2026-03-11",
      totalTokens: 5_000_000,
      activeSeconds: 7200,
      sessions: 6,
    });
    expect(summary.peakMonth).toEqual({
      month: 3,
      totalTokens: 10_000_000,
      activeDays: 2,
    });
    expect(summary.monthly).toHaveLength(12);
    expect(summary.monthly[2].estimatedCostUsd).toBeCloseTo(4.8, 6);
    expect(summary.monthly[11].estimatedCostUsd).toBeCloseTo(2.0, 6);
    expect(summary.monthly[0].estimatedCostUsd).toBeNull();

    // Streaks
    expect(summary.streaks).toEqual({
      longestStreak: 2,
      longestStreakStart: "2026-03-10",
      longestStreakEnd: "2026-03-11",
      currentStreak: 2,
      firstActiveDate: "2026-03-10",
      lastActiveDate: "2026-12-30",
    });

    expect(summary.heatmap).toHaveLength(4);
    expect(summary.heatmap[0].date).toBe("2026-03-10");

    // Top models: claude-sonnet-4 (8M, primary source claude-code), gpt-5 (4M), unpriced-custom-model (2M, null cost)
    expect(summary.distinctModelCount).toBe(3);
    expect(summary.topModels).toHaveLength(3);
    expect(summary.topModels[0]).toMatchObject({
      model: "claude-sonnet-4",
      source: "claude-code",
      totalTokens: 8_000_000,
    });
    expect(summary.topModels[2]).toMatchObject({
      model: "unpriced-custom-model",
      estimatedCostUsd: null,
    });

    // Top tools: snow-app + snow merged under "snow" with label "Snow" (5M), claude-code (5M), codex (4M)
    expect(summary.distinctToolCount).toBe(3);
    const snowTool = summary.topTools.find((tool) => tool.source === "snow");
    expect(snowTool).toMatchObject({
      source: "snow",
      label: "Snow",
      totalTokens: 5_000_000,
    });
    expect(snowTool?.estimatedCostUsd).toBeCloseTo(1.8, 6);

    // Pricing match lookup cached once per unique model
    expect(mocks.resolveOfficialPricingMatch).toHaveBeenCalledTimes(3);

    // Rhythm & ranking
    expect(summary.rhythm.hourly).toHaveLength(24);
    expect(summary.rhythm.peakHour).toBe(14);
    expect(summary.rhythm.weekendShare).toBeCloseTo(6 / 14, 6);
    expect(summary.ranking).toEqual({
      globalRank: 5,
      totalRankedUsers: 200,
      topPercentile: 2.5,
    });

    // Arena: 7 valid unique codes -> top 5 sorted by tier (special > gold > silver > bronze) then newest
    expect(summary.arena.level).toBe(5);
    expect(summary.arena.totalScore).toBe(1850);
    expect(summary.arena.achievementsUnlockedInYear).toBe(7);
    expect(summary.arena.highlightedAchievements).toHaveLength(5);
    expect(summary.arena.highlightedAchievements.map((a) => a.code)).toEqual([
      "active_days_365",
      "sessions_100k",
      "active_days_100",
      "streak_30",
      "streak_7",
    ]);
  });

  it("handles empty usage year and gracefully recovers when optional subqueries reject", async () => {
    mocks.getPricingCatalog.mockRejectedValue(new Error("pricing down"));
    mocks.prisma.$queryRaw.mockRejectedValue(new Error("sql timeout"));
    mocks.getArenaSummaryForProfile.mockRejectedValue(new Error("arena down"));
    mocks.prisma.achievementAward.findMany.mockRejectedValue(new Error("db"));
    mocks.prisma.userAchievement.findMany.mockRejectedValue(new Error("db"));

    const summary = await getAnnualSummaryForUser({
      userId: "user-alice",
      year: 2025,
      now: NOW,
    });

    expect(summary).not.toBeNull();
    if (!summary) return;

    expect(summary.hasData).toBe(false);
    expect(summary.isYearInProgress).toBe(false);
    expect(summary.availableYears).toEqual([2026, 2025]);
    expect(summary.totals.estimatedCostUsd).toBeNull();
    expect(summary.peakDay).toBeNull();
    expect(summary.peakMonth).toBeNull();
    expect(summary.monthly).toHaveLength(12);
    expect(summary.rhythm.hourly).toHaveLength(24);
    expect(summary.rhythm.peakHour).toBeNull();
    expect(summary.ranking).toEqual({
      globalRank: null,
      totalRankedUsers: 0,
      topPercentile: null,
    });
    expect(summary.arena).toEqual({
      level: 0,
      totalScore: 0,
      achievementsUnlockedInYear: 0,
      highlightedAchievements: [],
    });
    expect(summary.persona).toBe("token_pioneer");
  });

  describe("getPublicAnnualSummaryByUsername visibility guards", () => {
    it("returns null for invalid year or missing user", async () => {
      expect(
        await getPublicAnnualSummaryByUsername({
          username: "alice",
          year: 2022,
          now: NOW,
        }),
      ).toBeNull();

      mocks.prisma.user.findUnique.mockResolvedValue(null);
      expect(
        await getPublicAnnualSummaryByUsername({
          username: "ghost",
          year: 2026,
          now: NOW,
        }),
      ).toBeNull();
    });

    it("hides private profiles from guests and other users, while allowing self and admins", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue(
        makeUser({ publicProfileEnabled: false }),
      );

      // Guest -> null
      expect(
        await getPublicAnnualSummaryByUsername({
          username: "Alice",
          year: 2026,
          now: NOW,
        }),
      ).toBeNull();

      // Other non-admin user -> null
      expect(
        await getPublicAnnualSummaryByUsername({
          username: "alice",
          year: 2026,
          viewerUserId: "user-bob",
          viewerIsAdmin: false,
          now: NOW,
        }),
      ).toBeNull();

      // Self -> allowed
      const selfView = await getPublicAnnualSummaryByUsername({
        username: "alice",
        year: 2026,
        viewerUserId: "user-alice",
        now: NOW,
      });
      expect(selfView?.user.username).toBe("alice");
      expect(selfView?.user.publicProfileEnabled).toBe(false);

      // Admin -> allowed
      const adminView = await getPublicAnnualSummaryByUsername({
        username: "alice",
        year: 2026,
        viewerUserId: "user-admin",
        viewerIsAdmin: true,
        now: NOW,
      });
      expect(adminView?.user.username).toBe("alice");
    });

    it("serves public profiles to anonymous visitors and normalizes username lookup", async () => {
      mocks.prisma.user.findUnique.mockResolvedValue(
        makeUser({ publicProfileEnabled: true }),
      );

      const publicView = await getPublicAnnualSummaryByUsername({
        username: "ALICE",
        year: 2026,
        now: NOW,
      });

      expect(mocks.prisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { username: "alice" } }),
      );
      expect(publicView?.user.username).toBe("alice");
    });
  });

  it("resets annual SVG guards cleanly", async () => {
    const loader = vi.fn().mockResolvedValue("<svg/>");
    await annualCardSvgCache.getOrLoad("k", loader);
    annualCardSvgIpRateLimiter.check("1.2.3.4");

    resetAnnualCardSvgGuards();

    await annualCardSvgCache.getOrLoad("k", loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
