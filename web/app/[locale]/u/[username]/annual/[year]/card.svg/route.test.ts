import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualSummaryData } from "@/lib/annual/types";
import {
  PUBLIC_SVG_IP_RATE_LIMIT,
  PUBLIC_SVG_USERNAME_RATE_LIMIT,
} from "@/lib/social/route-guards";

const mocks = vi.hoisted(() => ({
  getPublicAnnualSummaryByUsername: vi.fn(),
}));

vi.mock("@/lib/annual/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/annual/queries")>()),
  getPublicAnnualSummaryByUsername: mocks.getPublicAnnualSummaryByUsername,
}));

import { resetAnnualCardSvgGuards } from "@/lib/annual/queries";

function sampleAnnualSummary(): AnnualSummaryData {
  return {
    year: 2026,
    generatedAt: "2026-12-30T12:00:00.000Z",
    isYearInProgress: true,
    totalDaysInYear: 365,
    elapsedDays: 364,
    availableYears: [2026],
    hasData: true,
    user: {
      id: "user-alice",
      username: "alice",
      name: "Alice",
      image: null,
      bio: null,
      publicProfileEnabled: true,
    },
    totals: {
      totalTokens: 50_000_000,
      inputTokens: 20_000_000,
      outputTokens: 10_000_000,
      reasoningTokens: 5_000_000,
      cachedTokens: 15_000_000,
      cacheCreationTokens: 0,
      estimatedCostUsd: 120.5,
      activeDays: 112,
      activeRatio: 112 / 364,
      totalActiveSeconds: 400_000,
      totalSessions: 310,
      totalMessages: 4200,
      totalUserMessages: 1400,
      cacheHitRate: 15 / 35,
      reasoningShare: 0.1,
      outputShare: 0.2,
    },
    streaks: {
      longestStreak: 19,
      longestStreakStart: "2026-07-01",
      longestStreakEnd: "2026-07-19",
      currentStreak: 4,
      firstActiveDate: "2026-01-10",
      lastActiveDate: "2026-12-30",
    },
    peakDay: {
      date: "2026-10-10",
      totalTokens: 3_000_000,
      activeSeconds: 18_000,
      sessions: 9,
    },
    peakMonth: {
      month: 10,
      totalTokens: 12_000_000,
      activeDays: 24,
    },
    monthly: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      totalTokens: idx === 9 ? 12_000_000 : 3_000_000,
      activeDays: 10,
      activeSeconds: 30_000,
      estimatedCostUsd: 10,
    })),
    heatmap: [{ date: "2026-10-10", totalTokens: 3_000_000, level: 4 }],
    topModels: [
      {
        model: "claude-sonnet-4",
        source: "claude-code",
        totalTokens: 35_000_000,
        share: 0.7,
        estimatedCostUsd: 90,
      },
    ],
    topTools: [
      {
        source: "claude-code",
        label: "claude-code",
        totalTokens: 40_000_000,
        share: 0.8,
        estimatedCostUsd: 100,
      },
    ],
    distinctModelCount: 3,
    distinctToolCount: 2,
    rhythm: {
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        totalTokens: hour === 22 ? 10_000_000 : 500_000,
      })),
      peakHour: 22,
      chronotype: "evening_sprinter",
      weekendShare: 0.25,
    },
    ranking: {
      globalRank: 8,
      totalRankedUsers: 800,
      topPercentile: 1,
    },
    arena: {
      level: 6,
      totalScore: 4200,
      achievementsUnlockedInYear: 9,
      highlightedAchievements: [],
    },
    persona: "token_pioneer",
    comparisons: {
      novelEquivalents: 416.7,
      codeLinesEstimated: 833_333,
      cacheSavedTokens: 15_000_000,
    },
  };
}

describe("GET /[locale]/u/[username]/annual/[year]/card.svg", () => {
  beforeAll(async () => {
    await import("./route");
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    resetAnnualCardSvgGuards();
  });

  it("serves a sandboxed 1200x630 SVG card with public cache headers", async () => {
    mocks.getPublicAnnualSummaryByUsername.mockResolvedValue(
      sampleAnnualSummary(),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new Request(
        "https://example.com/en/u/alice/annual/2026/card.svg?theme=aurora",
      ),
      {
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2026",
        }),
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "image/svg+xml; charset=utf-8",
    );
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=300, s-maxage=300",
    );
    expect(response.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    const body = await response.text();
    expect(body).toContain('width="1200" height="630"');
    expect(body).toContain("@alice");
    expect(body).toContain("$120.50");
    expect(mocks.getPublicAnnualSummaryByUsername).toHaveBeenCalledWith({
      username: "alice",
      year: 2026,
    });
  });

  it("supports zh locale and hideCost=1 query param", async () => {
    mocks.getPublicAnnualSummaryByUsername.mockResolvedValue(
      sampleAnnualSummary(),
    );

    const { GET } = await import("./route");
    const response = await GET(
      new Request(
        "https://example.com/zh/u/alice/annual/2026/card.svg?theme=paper&hideCost=1",
      ),
      {
        params: Promise.resolve({
          locale: "zh",
          username: "alice",
          year: "2026",
        }),
      },
    );

    const body = await response.text();
    expect(body).toContain("2026 年度总结");
    expect(body).not.toContain("$120.50");
    expect(body).toContain("总会话数");
  });

  it("returns 404 before querying DB for invalid locale, username, or year", async () => {
    const { GET } = await import("./route");

    await Promise.all([
      ...["fr", "en-x-bad", "zh_CN"].map((badLocale) =>
        expect(
          GET(
            new Request(
              `https://example.com/${badLocale}/u/alice/annual/2026/card.svg`,
            ),
            {
              params: Promise.resolve({
                locale: badLocale,
                username: "alice",
                year: "2026",
              }),
            },
          ),
        ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" }),
      ),
      ...["ab", "bad-user", "a".repeat(31)].map((badUsername) =>
        expect(
          GET(
            new Request(
              `https://example.com/en/u/${encodeURIComponent(badUsername)}/annual/2026/card.svg`,
            ),
            {
              params: Promise.resolve({
                locale: "en",
                username: badUsername,
                year: "2026",
              }),
            },
          ),
        ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" }),
      ),
      ...["2023", "2099", "notayear"].map((badYear) =>
        expect(
          GET(
            new Request(
              `https://example.com/en/u/alice/annual/${badYear}/card.svg`,
            ),
            {
              params: Promise.resolve({
                locale: "en",
                username: "alice",
                year: badYear,
              }),
            },
          ),
        ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" }),
      ),
    ]);

    expect(mocks.getPublicAnnualSummaryByUsername).not.toHaveBeenCalled();
  });

  it("masks private and missing profiles identically with 404", async () => {
    mocks.getPublicAnnualSummaryByUsername.mockResolvedValue(null);

    const { GET } = await import("./route");
    await expect(
      GET(
        new Request("https://example.com/en/u/private_u/annual/2026/card.svg"),
        {
          params: Promise.resolve({
            locale: "en",
            username: "private_u",
            year: "2026",
          }),
        },
      ),
    ).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });

  it("deduplicates single-flight and TTL-cached loads ignoring cache-busting query params", async () => {
    let release!: () => void;
    mocks.getPublicAnnualSummaryByUsername.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(sampleAnnualSummary());
        }),
    );

    const { GET } = await import("./route");
    const req1 = GET(
      new Request("https://example.com/en/u/alice/annual/2026/card.svg?cb=1"),
      {
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2026",
        }),
      },
    );
    const req2 = GET(
      new Request("https://example.com/en/u/alice/annual/2026/card.svg?cb=2"),
      {
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2026",
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [res1, res2] = await Promise.all([req1, req2]);

    expect(mocks.getPublicAnnualSummaryByUsername).toHaveBeenCalledTimes(1);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    const res3 = await GET(
      new Request("https://example.com/en/u/alice/annual/2026/card.svg?cb=999"),
      {
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2026",
        }),
      },
    );
    expect(res3.status).toBe(200);
    expect(mocks.getPublicAnnualSummaryByUsername).toHaveBeenCalledTimes(1);
  });

  it("enforces per-IP (60/min) and per-username (120/min) rate limits", async () => {
    mocks.getPublicAnnualSummaryByUsername.mockResolvedValue(
      sampleAnnualSummary(),
    );
    const { GET } = await import("./route");

    const ipAllowed = await Promise.all(
      Array.from({ length: PUBLIC_SVG_IP_RATE_LIMIT.limit }, (_, i) =>
        GET(
          new Request(
            `https://example.com/en/u/alice/annual/2026/card.svg?cb=${i}`,
            { headers: { "x-real-ip": "198.51.100.20" } },
          ),
          {
            params: Promise.resolve({
              locale: "en",
              username: "alice",
              year: "2026",
            }),
          },
        ),
      ),
    );
    for (const res of ipAllowed) {
      expect(res.status).toBe(200);
    }

    const ipBlocked = await GET(
      new Request(
        "https://example.com/en/u/alice/annual/2026/card.svg?cb=over",
        {
          headers: { "x-real-ip": "198.51.100.20" },
        },
      ),
      {
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2026",
        }),
      },
    );
    expect(ipBlocked.status).toBe(429);
    await expect(ipBlocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });

    // Reset and verify per-username rate limit across rotating IPs
    resetAnnualCardSvgGuards();
    const usernameAllowed = await Promise.all(
      Array.from({ length: PUBLIC_SVG_USERNAME_RATE_LIMIT.limit }, (_, i) =>
        GET(
          new Request("https://example.com/en/u/bob/annual/2026/card.svg", {
            headers: {
              "x-real-ip": `198.51.${Math.floor(i / 50)}.${i % 50}`,
            },
          }),
          {
            params: Promise.resolve({
              locale: "en",
              username: "bob",
              year: "2026",
            }),
          },
        ),
      ),
    );
    for (const res of usernameAllowed) {
      expect(res.status).toBe(200);
    }

    const usernameBlocked = await GET(
      new Request("https://example.com/en/u/bob/annual/2026/card.svg", {
        headers: { "x-real-ip": "203.0.113.99" },
      }),
      {
        params: Promise.resolve({
          locale: "en",
          username: "bob",
          year: "2026",
        }),
      },
    );
    expect(usernameBlocked.status).toBe(429);
  });
});
