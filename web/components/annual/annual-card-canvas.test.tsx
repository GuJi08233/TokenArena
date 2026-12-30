// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANNUAL_CARD_TEMPLATES,
  ANNUAL_CARD_THEMES,
  type AnnualSummaryData,
} from "@/lib/annual/types";
import {
  AnnualCardCanvas,
  buildAnnualCardSvgUrl,
  buildAnnualPublicUrl,
  resolveAnnualOrigin,
} from "./annual-card-canvas";
import { AnnualMiniHeatmap } from "./annual-mini-charts";
import {
  formatTopPercentileValue,
  getAnnualThemePalette,
  resolveAchievementIconKey,
} from "./annual-themes";

vi.mock("next-intl", () => ({
  useTranslations:
    (namespace: string) =>
    (key: string, values?: Record<string, string | number>) => {
      if (!values) {
        return `${namespace}.${key}`;
      }
      const suffix = Object.entries(values)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      return `${namespace}.${key}(${suffix})`;
    },
}));

vi.mock("next/image", () => ({
  default: ({
    src,
    alt,
    className,
  }: {
    src: string;
    alt: string;
    className?: string;
  }) => <span data-mock-image={src} data-alt={alt} className={className} />,
}));

vi.mock("react-qr-code", () => ({
  default: ({ value, size }: { value: string; size: number }) => (
    <svg data-testid="qr-code" data-value={value} width={size} height={size} />
  ),
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function buildSampleSummary(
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
      id: "user_1",
      username: "ada_builder",
      name: "Ada",
      image: null,
      bio: "Shipping with AI",
      publicProfileEnabled: true,
    },
    totals: {
      totalTokens: 128_450_000,
      inputTokens: 45_000_000,
      outputTokens: 28_000_000,
      reasoningTokens: 14_450_000,
      cachedTokens: 35_000_000,
      cacheCreationTokens: 6_000_000,
      estimatedCostUsd: 412.75,
      activeDays: 218,
      activeRatio: 0.598,
      totalActiveSeconds: 512_400,
      totalSessions: 482,
      totalMessages: 4210,
      totalUserMessages: 1620,
      cacheHitRate: 0.407,
      reasoningShare: 0.112,
      outputShare: 0.218,
    },
    streaks: {
      longestStreak: 29,
      longestStreakStart: "2026-08-01",
      longestStreakEnd: "2026-08-29",
      currentStreak: 11,
      firstActiveDate: "2026-01-03",
      lastActiveDate: "2026-12-30",
    },
    peakDay: {
      date: "2026-11-18",
      totalTokens: 4_850_000,
      activeSeconds: 28_800,
      sessions: 14,
    },
    peakMonth: {
      month: 11,
      totalTokens: 24_100_000,
      activeDays: 28,
    },
    monthly: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      totalTokens: idx === 10 ? 24_100_000 : (idx + 1) * 1_200_000,
      activeDays: idx === 10 ? 28 : 15,
      activeSeconds: 36_000,
      estimatedCostUsd: 35,
    })),
    heatmap: [
      { date: "2026-01-03", totalTokens: 500_000, level: 2 },
      { date: "2026-11-18", totalTokens: 4_850_000, level: 4 },
    ],
    topModels: [
      {
        model: "claude-opus-4-1",
        source: "claude-code",
        totalTokens: 72_000_000,
        share: 0.56,
        estimatedCostUsd: 260,
      },
      {
        model: "gpt-5-codex",
        source: "codex",
        totalTokens: 38_000_000,
        share: 0.3,
        estimatedCostUsd: 112,
      },
    ],
    topTools: [
      {
        source: "claude-code",
        label: "Claude Code",
        totalTokens: 78_000_000,
        share: 0.61,
        estimatedCostUsd: 280,
      },
      {
        source: "codex",
        label: "Codex",
        totalTokens: 50_450_000,
        share: 0.39,
        estimatedCostUsd: 132.75,
      },
    ],
    distinctModelCount: 6,
    distinctToolCount: 3,
    rhythm: {
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        totalTokens: hour === 22 ? 18_500_000 : 1_500_000,
      })),
      peakHour: 22,
      chronotype: "night_owl",
      weekendShare: 0.31,
    },
    ranking: {
      globalRank: 18,
      totalRankedUsers: 1200,
      topPercentile: 1.5,
    },
    arena: {
      level: 7,
      totalScore: 9420,
      achievementsUnlockedInYear: 12,
      highlightedAchievements: [
        {
          code: "streak_14",
          tier: "gold",
          iconKey: "flame",
          awardedAt: "2026-08-14T10:00:00.000Z",
        },
      ],
    },
    persona: "deep_thinker",
    comparisons: {
      novelEquivalents: 98.4,
      codeLinesEstimated: 1_850_000,
      cacheSavedTokens: 35_000_000,
    },
    ...overrides,
  };
}

describe("AnnualCardCanvas", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  it("renders all 4 templates across themes and invokes onReady", () => {
    const summary = buildSampleSummary();
    const onReady = vi.fn();

    for (const template of ANNUAL_CARD_TEMPLATES) {
      for (const theme of ANNUAL_CARD_THEMES) {
        act(() => {
          root.render(
            <AnnualCardCanvas
              summary={summary}
              template={template}
              theme={theme}
              privacy={{ hideCost: false, hideUsername: false }}
              locale="en"
              appOrigin="https://token.example.com"
              size={template === "receipt" ? "export" : "preview"}
              onReady={onReady}
            />,
          );
        });

        const card = container.querySelector('[data-slot="annual-card"]');
        expect(card?.getAttribute("data-template")).toBe(template);
        expect(card?.getAttribute("data-theme")).toBe(theme);
        expect(container.textContent).toContain("@ada_builder");
        expect(container.textContent).toContain("128.5M");
      }
    }

    expect(onReady).toHaveBeenCalled();
  });

  it("respects hideCost and hideUsername privacy settings on every template", () => {
    const summary = buildSampleSummary();

    for (const template of ANNUAL_CARD_TEMPLATES) {
      act(() => {
        root.render(
          <AnnualCardCanvas
            summary={summary}
            template={template}
            theme="newyear"
            privacy={{ hideCost: true, hideUsername: true }}
            locale="en"
            appOrigin="https://token.example.com"
            size="export"
          />,
        );
      });

      expect(container.textContent).not.toContain("ada_builder");
      expect(container.textContent).not.toContain("$412.75");
      expect(container.textContent).toContain("annual.card.anonymousBuilder");

      const qr = container.querySelector('[data-testid="qr-code"]');
      if (qr) {
        expect(qr.getAttribute("data-value")).toBe("https://token.example.com");
      }
    }
  });

  it("renders fallbacks cleanly when optional leader/ranking/cost fields are empty", () => {
    const sparse = buildSampleSummary({
      totals: {
        ...buildSampleSummary().totals,
        estimatedCostUsd: null,
      },
      topModels: [],
      topTools: [],
      peakDay: null,
      peakMonth: null,
      ranking: {
        globalRank: null,
        totalRankedUsers: 0,
        topPercentile: null,
      },
      rhythm: {
        hourly: [],
        peakHour: null,
        chronotype: "day_architect",
        weekendShare: 0,
      },
    });

    for (const template of ANNUAL_CARD_TEMPLATES) {
      act(() => {
        root.render(
          <AnnualCardCanvas
            summary={sparse}
            template={template}
            theme="paper"
            privacy={{ hideCost: false, hideUsername: false }}
            locale="zh"
            appOrigin="https://token.example.com"
            size="preview"
          />,
        );
      });
      expect(
        container.querySelector(`[data-template="${template}"]`),
      ).not.toBeNull();
    }
  });

  it("builds public share URLs, SVG URLs, percentile strings, theme helpers, and leap-year heatmap", () => {
    expect(resolveAnnualOrigin("https://example.com/")).toBe(
      "https://example.com",
    );
    expect(
      buildAnnualPublicUrl({
        locale: "zh",
        username: "ada.dev",
        year: 2026,
        theme: "obsidian",
        appOrigin: "https://example.com/",
      }),
    ).toBe("https://example.com/zh/u/ada.dev/annual/2026?theme=obsidian");
    expect(
      buildAnnualCardSvgUrl({
        locale: "en",
        username: "ada.dev",
        year: 2026,
        theme: "aurora",
        appOrigin: "https://example.com",
      }),
    ).toBe(
      "https://example.com/en/u/ada.dev/annual/2026/card.svg?theme=aurora",
    );

    expect(formatTopPercentileValue(0)).toBe("0.1");
    expect(formatTopPercentileValue(1.5)).toBe("1.5");
    expect(formatTopPercentileValue(14.6)).toBe("15");
    expect(resolveAchievementIconKey("flame")).toBe("flame");
    expect(resolveAchievementIconKey("nonexistent")).toBe("sparkles");

    const palette = getAnnualThemePalette("aurora");
    act(() => {
      root.render(
        <AnnualMiniHeatmap
          year={2024}
          days={[{ date: "2024-02-29", totalTokens: 1000, level: 3 }]}
          levels={palette.heatmapLevels}
          ariaLabel="2024 heatmap"
        />,
      );
    });
    expect(container.querySelectorAll("rect").length).toBe(366);
  });
});
