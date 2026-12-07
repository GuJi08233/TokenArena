import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLeaderboardEligibleSourceFilter } from "@/lib/usage/sources";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  aggregateBuckets: vi.fn(),
  groupByBuckets: vi.fn(),
  aggregateSessions: vi.fn(),
  findManySessions: vi.fn(),
  findManyLeaderboardDays: vi.fn(),
  getPricingCatalog: vi.fn(),
  resolveOfficialPricingMatch: vi.fn(),
  estimateCostUsd: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: mocks.findUnique,
    },
    usageBucket: {
      aggregate: mocks.aggregateBuckets,
      groupBy: mocks.groupByBuckets,
    },
    usageSession: {
      aggregate: mocks.aggregateSessions,
      findMany: mocks.findManySessions,
    },
    leaderboardUserDay: {
      findMany: mocks.findManyLeaderboardDays,
    },
  },
}));

vi.mock("@/lib/pricing/catalog", () => ({
  getPricingCatalog: mocks.getPricingCatalog,
}));

vi.mock("@/lib/pricing/resolve", () => ({
  resolveOfficialPricingMatch: mocks.resolveOfficialPricingMatch,
  estimateCostUsd: mocks.estimateCostUsd,
}));

function makeBadgeData(overrides: Record<string, unknown> = {}) {
  return {
    username: "alice",
    publicProfileEnabled: true,
    totalTokens: 1500,
    estimatedCostUsd: 2,
    activeSeconds: 7200,
    totalSeconds: 14400,
    sessions: 3,
    currentStreakDays: 3,
    ...overrides,
  };
}

describe("social badges", () => {
  it("aggregates public badge data and computes streak", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "user_1",
      username: "alice",
      usagePreference: {
        publicProfileEnabled: true,
        timezone: "UTC",
      },
    });
    mocks.getPricingCatalog.mockResolvedValue({});
    mocks.groupByBuckets.mockImplementation(({ by }: { by: string[] }) =>
      by[0] === "model"
        ? Promise.resolve([
            {
              model: "gpt-x",
              _sum: {
                totalTokens: BigInt(1000),
                inputTokens: BigInt(600),
                outputTokens: BigInt(300),
                reasoningTokens: BigInt(50),
                cachedTokens: BigInt(50),
              },
            },
            {
              model: "gpt-y",
              _sum: {
                totalTokens: BigInt(500),
                inputTokens: BigInt(250),
                outputTokens: BigInt(200),
                reasoningTokens: BigInt(25),
                cachedTokens: BigInt(25),
              },
            },
          ])
        : Promise.resolve([
            { bucketStart: new Date("2026-04-01T12:00:00.000Z") },
            { bucketStart: new Date("2026-04-02T12:00:00.000Z") },
          ]),
    );
    mocks.aggregateSessions.mockResolvedValue({
      _sum: {
        activeSeconds: 7200,
        durationSeconds: 14400,
      },
      _count: {
        _all: 3,
      },
    });
    mocks.findManySessions.mockResolvedValue([
      { firstMessageAt: new Date("2026-04-01T09:00:00.000Z") },
      { firstMessageAt: new Date("2026-04-02T09:00:00.000Z") },
      { firstMessageAt: new Date("2026-04-03T09:00:00.000Z") },
    ]);
    mocks.resolveOfficialPricingMatch.mockReturnValue({
      cost: { input: 0, output: 0, reasoning: 0, cache: 0 },
    });
    mocks.estimateCostUsd
      .mockReturnValueOnce({ totalUsd: 1.25 })
      .mockReturnValueOnce({ totalUsd: 0.75 });
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-03T13:00:00.000Z"));

    const { getPublicBadgeData } = await import("@/lib/social/badges");
    const result = await getPublicBadgeData({ username: "Alice" });

    expect(result).toEqual({
      kind: "ok",
      data: expect.objectContaining({
        username: "alice",
        totalTokens: 1500,
        estimatedCostUsd: 2,
        activeSeconds: 7200,
        totalSeconds: 14400,
        sessions: 3,
        currentStreakDays: 3,
      }),
    });

    vi.useRealTimers();
  });

  it("returns private state without leaking aggregates", async () => {
    mocks.findUnique.mockResolvedValue({
      id: "user_2",
      username: "private_user",
      usagePreference: {
        publicProfileEnabled: false,
        timezone: "UTC",
      },
    });
    mocks.groupByBuckets.mockClear();

    const { getPublicBadgeData } = await import("@/lib/social/badges");
    const result = await getPublicBadgeData({ username: "private_user" });

    expect(result).toEqual({
      kind: "private",
      username: "private_user",
    });
    expect(mocks.groupByBuckets).not.toHaveBeenCalled();
  });

  it("uses daily leaderboard rows for Shanghai streaks", async () => {
    mocks.findManySessions.mockClear();
    mocks.findManyLeaderboardDays.mockClear();
    mocks.findUnique.mockResolvedValue({
      id: "user_3",
      username: "shanghai_user",
      usagePreference: {
        publicProfileEnabled: true,
        timezone: "Asia/Shanghai",
      },
    });
    mocks.getPricingCatalog.mockResolvedValue({});
    mocks.groupByBuckets.mockResolvedValue([
      {
        model: "gpt-x",
        _sum: {
          totalTokens: BigInt(100),
          inputTokens: BigInt(100),
          outputTokens: BigInt(0),
          reasoningTokens: BigInt(0),
          cachedTokens: BigInt(0),
          cacheCreationTokens: BigInt(0),
        },
      },
    ]);
    mocks.findManyLeaderboardDays.mockResolvedValue([
      { statDate: new Date("2026-04-01T16:00:00.000Z") },
      { statDate: new Date("2026-04-02T16:00:00.000Z") },
      { statDate: new Date("2026-04-03T16:00:00.000Z") },
    ]);
    mocks.aggregateSessions.mockResolvedValue({
      _sum: { activeSeconds: 60, durationSeconds: 120 },
      _count: { _all: 1 },
    });
    mocks.resolveOfficialPricingMatch.mockReturnValue(null);
    mocks.estimateCostUsd.mockReturnValue(null);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-04T02:00:00.000Z"));

    const { getPublicBadgeData } = await import("./badges");
    const result = await getPublicBadgeData({ username: "shanghai_user" });

    expect(result).toMatchObject({
      kind: "ok",
      data: { currentStreakDays: 3 },
    });
    expect(mocks.findManyLeaderboardDays).toHaveBeenCalledOnce();
    expect(mocks.findManySessions).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("renders svg badge output", async () => {
    const { TOKEN_ARENA_LOGO_PATHS, parsePublicBadgeStyle, renderBadgeSvg } =
      await import("@/lib/social/badges");

    const svg = renderBadgeSvg(
      {
        kind: "ok",
        data: {
          username: "alice",
          publicProfileEnabled: true,
          totalTokens: 1_250_000,
          estimatedCostUsd: 12.3,
          activeSeconds: 3600 * 48,
          totalSeconds: 3600 * 60,
          sessions: 10,
          currentStreakDays: 7,
        },
      },
      {
        metric: "tokens",
        theme: "dark",
        style: "for-the-badge",
      },
    );

    expect(svg).toContain("<svg");
    expect(svg).toContain("TokenArena tokens: 1.3M");
    expect(svg).toContain(">tokens<");
    expect(svg).toContain("1.3M");
    expect(svg).toContain('height="28"');
    expect(svg).toContain(TOKEN_ARENA_LOGO_PATHS.primary.slice(0, 40));
    expect(parsePublicBadgeStyle("plastic")).toBe("plastic");
    expect(parsePublicBadgeStyle("flat-square")).toBe("flat-square");
    expect(parsePublicBadgeStyle("rounded")).toBe("flat");
  });

  it("matches shields-like compact sizing for flat badges", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");

    const svg = renderBadgeSvg(
      {
        kind: "ok",
        data: {
          username: "alice",
          publicProfileEnabled: true,
          totalTokens: 123,
          estimatedCostUsd: 1.2,
          activeSeconds: 3600,
          totalSeconds: 3600,
          sessions: 1,
          currentStreakDays: 3,
        },
      },
      {
        metric: "tokens",
        theme: "dark",
        style: "flat",
      },
    );

    expect(svg).toContain('height="20"');
    const width = Number(svg.match(/width="([0-9]+)"/)?.[1] ?? "0");
    expect(width).toBeGreaterThanOrEqual(96);
  });

  // ---- New tests added for coverage ----

  it("formatShortNumber edge cases via renderBadgeSvg", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");

    const billionSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ totalTokens: 2_500_000_000 }) },
      { metric: "tokens", theme: "dark", style: "flat" },
    );
    expect(billionSvg).toContain("2.5B");

    const smallSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ totalTokens: 42 }) },
      { metric: "tokens", theme: "dark", style: "flat" },
    );
    expect(smallSvg).toContain(">42<");

    const thousandsSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ totalTokens: 15_000 }) },
      { metric: "tokens", theme: "dark", style: "flat" },
    );
    expect(thousandsSvg).toContain("15K");
  });

  it("formatShortUsd edge cases via renderBadgeSvg", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");

    const zeroSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ estimatedCostUsd: 0 }) },
      { metric: "cost", theme: "dark", style: "flat" },
    );
    expect(zeroSvg).toContain("$0");

    const tinySvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ estimatedCostUsd: 0.005 }) },
      { metric: "cost", theme: "dark", style: "flat" },
    );
    expect(tinySvg).toContain("$0.005");

    const midSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ estimatedCostUsd: 12.34 }) },
      { metric: "cost", theme: "dark", style: "flat" },
    );
    expect(midSvg).toContain("$12.3");

    const largeSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ estimatedCostUsd: 5_000 }) },
      { metric: "cost", theme: "dark", style: "flat" },
    );
    expect(largeSvg).toMatch(/\$5\.?0?K/i);
  });

  it("parsePublicBadgeMetric returns valid metrics and null for invalid", async () => {
    const { parsePublicBadgeMetric } = await import("@/lib/social/badges");

    expect(parsePublicBadgeMetric("streak")).toBe("streak");
    expect(parsePublicBadgeMetric("tokens")).toBe("tokens");
    expect(parsePublicBadgeMetric("active_time")).toBe("active_time");
    expect(parsePublicBadgeMetric("total_time")).toBe("total_time");
    expect(parsePublicBadgeMetric("cost")).toBe("cost");
    expect(parsePublicBadgeMetric("unknown")).toBeNull();
    expect(parsePublicBadgeMetric("")).toBeNull();
    expect(parsePublicBadgeMetric(null)).toBeNull();
    expect(parsePublicBadgeMetric(undefined)).toBeNull();
  });

  it("parsePublicBadgeTheme returns light/dark correctly", async () => {
    const { parsePublicBadgeTheme } = await import("@/lib/social/badges");

    expect(parsePublicBadgeTheme("light")).toBe("light");
    expect(parsePublicBadgeTheme("dark")).toBe("dark");
    expect(parsePublicBadgeTheme("blue")).toBe("dark");
    expect(parsePublicBadgeTheme("")).toBe("dark");
    expect(parsePublicBadgeTheme(null)).toBe("dark");
    expect(parsePublicBadgeTheme(undefined)).toBe("dark");
  });

  it("renders badge SVG for not_found status", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");

    const svg = renderBadgeSvg(
      { kind: "not_found", username: "ghost_user" },
      { metric: "tokens", theme: "dark", style: "flat" },
    );

    expect(svg).toContain("<svg");
    expect(svg).toContain(">unavailable<");
    expect(svg).toContain(">tokens<");
  });

  it("renders a private profile exactly like a missing one", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");
    const config = { metric: "cost", theme: "dark", style: "flat" } as const;

    const privateSvg = renderBadgeSvg(
      { kind: "private", username: "hidden_user" },
      config,
    );

    expect(privateSvg).toContain(">cost<");
    expect(privateSvg).not.toContain("private");
    expect(privateSvg).toBe(
      renderBadgeSvg({ kind: "not_found", username: "ghost_user" }, config),
    );
  });

  it("renders badge SVG with light theme", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");

    const svg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData() },
      { metric: "tokens", theme: "light", style: "flat" },
    );

    expect(svg).toContain('fill="#f5f5f5"');
    expect(svg).toContain('fill="#252525"');
    expect(svg).toContain('fill="#fafafa"');
  });

  it("renders different metric types correctly", async () => {
    const { renderBadgeSvg } = await import("@/lib/social/badges");

    const streakSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ currentStreakDays: 14 }) },
      { metric: "streak", theme: "dark", style: "flat" },
    );
    expect(streakSvg).toContain(">14d<");
    expect(streakSvg).toContain(">streak<");

    const activeSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ activeSeconds: 7200 }) },
      { metric: "active_time", theme: "dark", style: "flat" },
    );
    expect(activeSvg).toContain(">2h<");
    expect(activeSvg).toContain(">active<");

    const totalSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ totalSeconds: 3600 * 25 }) },
      { metric: "total_time", theme: "dark", style: "flat" },
    );
    expect(totalSvg).toContain(">1d<");
    expect(totalSvg).toContain(">total<");

    const costSvg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData({ estimatedCostUsd: 3.5 }) },
      { metric: "cost", theme: "dark", style: "flat" },
    );
    expect(costSvg).toContain(">$3.50<");
    expect(costSvg).toContain(">cost<");
  });
});

describe("badge streak lookup", () => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const now = new Date("2026-04-30T18:00:00.000Z");

  /** One bucket per day at noon UTC, for `days` days ending today. */
  function dailyActivity(days: number) {
    return Array.from(
      { length: days },
      (_, index) => new Date(Date.UTC(2026, 3, 30, 12) - index * DAY_MS),
    );
  }

  function bucketWindows() {
    return mocks.groupByBuckets.mock.calls.flatMap(([query]) =>
      query.by[0] === "bucketStart"
        ? [query.where.bucketStart?.gte ?? null]
        : [],
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    mocks.findUnique.mockResolvedValue({
      id: "user_streak",
      username: "streaker",
      usagePreference: { publicProfileEnabled: true, timezone: "UTC" },
    });
    mocks.getPricingCatalog.mockResolvedValue(null);
    mocks.findManySessions.mockResolvedValue([]);
    mocks.aggregateSessions.mockResolvedValue({
      _sum: { activeSeconds: 0, durationSeconds: 0 },
      _count: { _all: 0 },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function useActivity(activity: Date[]) {
    // Answers like the database would: only rows inside the requested window.
    mocks.groupByBuckets.mockImplementation(({ by, where }) =>
      Promise.resolve(
        by[0] === "model"
          ? []
          : activity.flatMap((bucketStart) =>
              !where.bucketStart || bucketStart >= where.bucketStart.gte
                ? [{ bucketStart }]
                : [],
            ),
      ),
    );
  }

  it("reads only recent activity for a short streak", async () => {
    useActivity([...dailyActivity(3), new Date("2025-01-01T12:00:00.000Z")]);

    const { getPublicBadgeData } = await import("./badges");
    const result = await getPublicBadgeData({ username: "streaker" });

    expect(result).toMatchObject({ data: { currentStreakDays: 3 } });
    // Every session the account ever synced used to be read on each request.
    expect(bucketWindows()).toEqual([new Date(now.getTime() - 45 * DAY_MS)]);
    const eligibleFilter = getLeaderboardEligibleSourceFilter();
    expect(eligibleFilter.in).not.toContain("muse");
    expect(mocks.findManySessions).toHaveBeenCalledWith({
      where: {
        userId: "user_streak",
        source: eligibleFilter,
        firstMessageAt: { gte: new Date(now.getTime() - 45 * DAY_MS) },
      },
      select: { firstMessageAt: true },
    });
    expect(mocks.groupByBuckets).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["model"],
        where: { userId: "user_streak", source: eligibleFilter },
      }),
    );
    expect(mocks.aggregateSessions).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: "user_streak", source: eligibleFilter },
      }),
    );
  });

  it("widens the window until the whole streak fits", async () => {
    useActivity(dailyActivity(60));

    const { getPublicBadgeData } = await import("./badges");
    const result = await getPublicBadgeData({ username: "streaker" });

    expect(result).toMatchObject({ data: { currentStreakDays: 60 } });
    expect(bucketWindows()).toEqual([
      new Date(now.getTime() - 45 * DAY_MS),
      new Date(now.getTime() - 90 * DAY_MS),
    ]);
  });

  it("stops after one window when there is no current streak", async () => {
    useActivity([new Date("2026-04-20T12:00:00.000Z")]);

    const { getPublicBadgeData } = await import("./badges");
    const result = await getPublicBadgeData({ username: "streaker" });

    expect(result).toMatchObject({ data: { currentStreakDays: 0 } });
    expect(bucketWindows()).toHaveLength(1);
  });

  it("counts a session-only day inside the window", async () => {
    useActivity(dailyActivity(2));
    mocks.findManySessions.mockResolvedValue([
      { firstMessageAt: new Date("2026-04-28T09:00:00.000Z") },
    ]);

    const { getPublicBadgeData } = await import("./badges");
    const result = await getPublicBadgeData({ username: "streaker" });

    expect(result).toMatchObject({ data: { currentStreakDays: 3 } });
  });

  it("executes only the DB queries needed for the requested metric", async () => {
    const { getPublicBadgeData } = await import("./badges");

    mocks.aggregateBuckets.mockResolvedValue({
      _sum: { totalTokens: BigInt(42_000) },
    });
    const tokensResult = await getPublicBadgeData({
      username: "streaker",
      metric: "tokens",
    });
    expect(tokensResult).toMatchObject({
      kind: "ok",
      data: { totalTokens: 42_000 },
    });
    expect(mocks.aggregateBuckets).toHaveBeenCalledOnce();
    expect(mocks.getPricingCatalog).not.toHaveBeenCalled();
    expect(mocks.groupByBuckets).not.toHaveBeenCalled();
    expect(mocks.findManySessions).not.toHaveBeenCalled();
    expect(mocks.aggregateSessions).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({
      id: "user_streak",
      username: "streaker",
      usagePreference: { publicProfileEnabled: true, timezone: "UTC" },
    });
    mocks.aggregateSessions.mockResolvedValue({
      _sum: { activeSeconds: 7200, durationSeconds: 10800 },
      _count: { _all: 2 },
    });
    const activeTimeResult = await getPublicBadgeData({
      username: "streaker",
      metric: "active_time",
    });
    expect(activeTimeResult).toMatchObject({
      kind: "ok",
      data: { activeSeconds: 7200, totalSeconds: 10800 },
    });
    expect(mocks.aggregateSessions).toHaveBeenCalledOnce();
    expect(mocks.aggregateBuckets).not.toHaveBeenCalled();
    expect(mocks.groupByBuckets).not.toHaveBeenCalled();
    expect(mocks.getPricingCatalog).not.toHaveBeenCalled();
    expect(mocks.findManySessions).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({
      id: "user_streak",
      username: "streaker",
      usagePreference: { publicProfileEnabled: true, timezone: "UTC" },
    });
    useActivity(dailyActivity(3));
    const streakResult = await getPublicBadgeData({
      username: "streaker",
      metric: "streak",
    });
    expect(streakResult).toMatchObject({
      kind: "ok",
      data: { currentStreakDays: 3 },
    });
    expect(mocks.aggregateBuckets).not.toHaveBeenCalled();
    expect(mocks.aggregateSessions).not.toHaveBeenCalled();
    expect(mocks.getPricingCatalog).not.toHaveBeenCalled();
  });

  it("computes yesterdayKey across DST fall-back and ignores future day keys", async () => {
    // 2026-11-01 23:30 EST in America/New_York = 2026-11-02T04:30:00Z.
    // Subtracting 24h yields 2026-11-01T00:30 EDT (same local day!), whereas
    // calendar subtraction correctly yields 2026-10-31.
    vi.setSystemTime(new Date("2026-11-02T04:30:00.000Z"));
    mocks.findUnique.mockResolvedValue({
      id: "user_dst",
      username: "dst_user",
      usagePreference: {
        publicProfileEnabled: true,
        timezone: "America/New_York",
      },
    });
    useActivity([
      new Date("2026-10-30T16:00:00.000Z"), // 2026-10-30 EDT
      new Date("2026-10-31T16:00:00.000Z"), // 2026-10-31 EDT (yesterday!)
      // Tomorrow bucket from +15h ingest tolerance (2026-11-02 local)
      new Date("2026-11-02T12:00:00.000Z"),
    ]);

    const { getPublicBadgeData } = await import("./badges");
    const result = await getPublicBadgeData({
      username: "dst_user",
      metric: "streak",
    });

    expect(result).toMatchObject({
      kind: "ok",
      data: { currentStreakDays: 2 },
    });
  });

  it("caps badge label length at 64 chars and strips XML 1.0 illegal control characters", async () => {
    const { MAX_BADGE_LABEL_LENGTH, renderBadgeSvg } = await import("./badges");

    const svg = renderBadgeSvg(
      { kind: "ok", data: makeBadgeData() },
      {
        metric: "tokens",
        theme: "dark",
        style: "flat",
        label: `ab\u0000\u0007\u000B\u001F${"c".repeat(100)}`,
      },
    );

    const expectedLabel = `ab${"c".repeat(MAX_BADGE_LABEL_LENGTH - 2)}`;
    expect(svg).toContain(`>${expectedLabel}<`);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting XML 1.0 illegal control characters are absent
    expect(svg).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/);
  });
});
