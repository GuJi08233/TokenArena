import { describe, expect, it } from "vitest";
import { escapeXml, renderAnnualSummarySvg } from "./svg-card";
import { ANNUAL_CARD_THEMES, type AnnualSummaryData } from "./types";

function makeSampleSummary(
  overrides: Partial<AnnualSummaryData> = {},
): AnnualSummaryData {
  return {
    year: 2026,
    generatedAt: "2026-12-30T12:00:00.000Z",
    isYearInProgress: true,
    totalDaysInYear: 365,
    elapsedDays: 364,
    availableYears: [2026, 2025],
    hasData: true,
    user: {
      id: "user-1",
      username: "alice",
      name: "Alice Builder",
      image: null,
      bio: "Shipping AI tools",
      publicProfileEnabled: true,
    },
    totals: {
      totalTokens: 128_500_000,
      inputTokens: 40_000_000,
      outputTokens: 18_500_000,
      reasoningTokens: 10_000_000,
      cachedTokens: 55_000_000,
      cacheCreationTokens: 5_000_000,
      estimatedCostUsd: 482.75,
      activeDays: 214,
      activeRatio: 214 / 364,
      totalActiveSeconds: 1_296_000,
      totalSessions: 842,
      totalMessages: 9420,
      totalUserMessages: 3120,
      cacheHitRate: 0.55,
      reasoningShare: 10 / 128.5,
      outputShare: 18.5 / 128.5,
    },
    streaks: {
      longestStreak: 28,
      longestStreakStart: "2026-08-01",
      longestStreakEnd: "2026-08-28",
      currentStreak: 5,
      firstActiveDate: "2026-01-03",
      lastActiveDate: "2026-12-30",
    },
    peakDay: {
      date: "2026-11-12",
      totalTokens: 5_400_000,
      activeSeconds: 28_800,
      sessions: 14,
    },
    peakMonth: {
      month: 11,
      totalTokens: 24_200_000,
      activeDays: 26,
    },
    monthly: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      totalTokens: idx === 10 ? 24_200_000 : (idx + 1) * 1_500_000,
      activeDays: 18,
      activeSeconds: 80_000,
      estimatedCostUsd: 35,
    })),
    heatmap: [{ date: "2026-11-12", totalTokens: 5_400_000, level: 4 }],
    topModels: [
      {
        model: "claude-sonnet-4-5",
        source: "claude-code",
        totalTokens: 78_000_000,
        share: 0.607,
        estimatedCostUsd: 310,
      },
    ],
    topTools: [
      {
        source: "claude-code",
        label: "claude-code",
        totalTokens: 82_000_000,
        share: 0.638,
        estimatedCostUsd: 325,
      },
    ],
    distinctModelCount: 5,
    distinctToolCount: 3,
    rhythm: {
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        totalTokens: hour === 23 ? 20_000_000 : 1_000_000,
      })),
      peakHour: 23,
      chronotype: "night_owl",
      weekendShare: 0.28,
    },
    ranking: {
      globalRank: 12,
      totalRankedUsers: 1200,
      topPercentile: 1,
    },
    arena: {
      level: 7,
      totalScore: 9200,
      achievementsUnlockedInYear: 14,
      highlightedAchievements: [
        {
          code: "tokens_100m",
          tier: "gold",
          iconKey: "trophy",
          awardedAt: "2026-11-12T10:00:00.000Z",
        },
      ],
    },
    persona: "marathon_builder",
    comparisons: {
      novelEquivalents: 1070.8,
      codeLinesEstimated: 1_541_667,
      cacheSavedTokens: 55_000_000,
    },
    ...overrides,
  };
}

describe("annual summary SVG renderer", () => {
  it("escapes XML characters and removes illegal XML 1.0 control characters", () => {
    expect(escapeXml('a&b<c>"d"\'e\u0000\u0007\u001F')).toBe(
      "a&amp;b&lt;c&gt;&quot;d&quot;&#39;e",
    );
  });

  it("renders a 1200x630 self-contained SVG across all 5 themes", () => {
    const summary = makeSampleSummary();

    for (const theme of ANNUAL_CARD_THEMES) {
      const svg = renderAnnualSummarySvg(summary, { locale: "en", theme });
      expect(svg).toContain('width="1200" height="630"');
      expect(svg).toContain('viewBox="0 0 1200 630"');
      expect(svg).toContain("TOKENARENA · 2026 ANNUAL SUMMARY");
      expect(svg).toContain("@alice");
      expect(svg).toContain("128.5M");
      expect(svg).toContain("Marathon Builder");
      expect(svg).toContain("#12 · TOP 1%");
      expect(svg).toContain("claude-sonnet-4-5");
      expect(svg).toContain("$482.75");
      expect(svg).not.toContain("<script");
      expect(svg).not.toContain("https://fonts");
    }
  });

  it("renders Chinese copy cleanly for zh locale", () => {
    const summary = makeSampleSummary({ isYearInProgress: false });
    const svg = renderAnnualSummarySvg(summary, {
      locale: "zh",
      theme: "newyear",
    });

    expect(svg).toContain("TOKENARENA · 2026 年度总结");
    expect(svg).toContain("耐力建造者");
    expect(svg).toContain("全球前 1%");
    expect(svg).toContain("夜猫子");
    expect(svg).toContain("完整年度档案");
    expect(svg).toContain("2026 年解锁 14 项成就");
    expect(svg).toContain("11月");
  });

  it("hides estimated cost and displays sessions when hideCost is true or cost is null", () => {
    const summary = makeSampleSummary();
    const hidden = renderAnnualSummarySvg(summary, {
      locale: "en",
      theme: "obsidian",
      hideCost: true,
    });

    expect(hidden).not.toContain("$482.75");
    expect(hidden).toContain("SESSIONS");
    expect(hidden).toContain("842");

    const nullCost = renderAnnualSummarySvg(
      makeSampleSummary({
        totals: { ...summary.totals, estimatedCostUsd: null },
      }),
      { locale: "en", theme: "paper" },
    );
    expect(nullCost).not.toContain("EST. COST");
    expect(nullCost).toContain("SESSIONS");
  });

  it("handles empty usage data without NaN or broken layout", () => {
    const empty = makeSampleSummary({
      hasData: false,
      totals: {
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: null,
        activeDays: 0,
        activeRatio: 0,
        totalActiveSeconds: 0,
        totalSessions: 0,
        totalMessages: 0,
        totalUserMessages: 0,
        cacheHitRate: 0,
        reasoningShare: 0,
        outputShare: 0,
      },
      streaks: {
        longestStreak: 0,
        longestStreakStart: null,
        longestStreakEnd: null,
        currentStreak: 0,
        firstActiveDate: null,
        lastActiveDate: null,
      },
      peakDay: null,
      peakMonth: null,
      monthly: [],
      topModels: [],
      topTools: [],
      rhythm: {
        hourly: [],
        peakHour: null,
        chronotype: "day_architect",
        weekendShare: 0,
      },
      ranking: {
        globalRank: null,
        totalRankedUsers: 0,
        topPercentile: null,
      },
      persona: "token_pioneer",
    });

    const svg = renderAnnualSummarySvg(empty, { locale: "en" });
    expect(svg).toContain('viewBox="0 0 1200 630"');
    expect(svg).toContain("Token Pioneer");
    expect(svg).not.toContain("NaN");
    expect(svg).not.toMatch(/TOP \d/);
    expect(svg).not.toContain(
      'font-family="ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "',
    );
  });

  it("escapes hostile XML/HTML payloads in user and model metadata", () => {
    const hostile = makeSampleSummary({
      user: {
        id: "user-x",
        username: "evil_user",
        name: '<script>alert("xss")</script>&co\u0007',
        image: null,
        bio: null,
        publicProfileEnabled: true,
      },
      topModels: [
        {
          model: 'very-long-model-name-<img src=x onerror="1">-v999',
          source: "codex",
          totalTokens: 1000,
          share: 1,
          estimatedCostUsd: null,
        },
      ],
      ranking: {
        globalRank: 3,
        totalRankedUsers: 0,
        topPercentile: null,
      },
    });

    const svg = renderAnnualSummarySvg(hostile, { locale: "en" });
    expect(svg).not.toContain("<script>");
    expect(svg).not.toContain("<img");
    expect(svg).toContain("&lt;script&gt;");
    expect(svg).toContain("#3");
    expect(svg).toContain("…");
  });
});
