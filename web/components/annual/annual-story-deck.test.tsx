// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualSummaryData } from "@/lib/annual/types";
import { AnnualStoryDeck } from "./annual-story-deck";

vi.mock("next-intl", () => ({
  useTranslations: (namespace: string) => {
    const fn = (key: string, values?: Record<string, string | number>) => {
      if (!values) {
        return `${namespace}.${key}`;
      }
      const suffix = Object.entries(values)
        .map(([k, v]) => `${k}=${v}`)
        .join(",");
      return `${namespace}.${key}(${suffix})`;
    };
    fn.has = (key: string) => key !== "unknown_code.title";
    return fn;
  },
}));

vi.mock("motion/react", () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => <>{children}</>,
  LazyMotion: ({ children }: { children: ReactNode }) => <>{children}</>,
  domAnimation: {},
  m: {
    div: ({
      children,
      className,
    }: {
      children: ReactNode;
      className?: string;
    }) => <div className={className}>{children}</div>,
  },
}));

vi.mock("@/components/ui/count-up", () => ({
  default: ({
    to,
    format,
  }: {
    to: number;
    format?: (value: number) => string;
  }) => <span>{format ? format(to) : String(to)}</span>,
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const baseSummary: AnnualSummaryData = {
  year: 2026,
  generatedAt: "2026-12-30T12:00:00.000Z",
  isYearInProgress: false,
  totalDaysInYear: 365,
  elapsedDays: 365,
  availableYears: [2026],
  hasData: true,
  user: {
    id: "u1",
    username: "grace",
    name: "Grace",
    image: null,
    bio: null,
    publicProfileEnabled: true,
  },
  totals: {
    totalTokens: 82_000_000,
    inputTokens: 30_000_000,
    outputTokens: 16_000_000,
    reasoningTokens: 10_000_000,
    cachedTokens: 22_000_000,
    cacheCreationTokens: 4_000_000,
    estimatedCostUsd: 245.5,
    activeDays: 192,
    activeRatio: 0.526,
    totalActiveSeconds: 320_000,
    totalSessions: 310,
    totalMessages: 2600,
    totalUserMessages: 980,
    cacheHitRate: 0.39,
    reasoningShare: 0.122,
    outputShare: 0.195,
  },
  streaks: {
    longestStreak: 21,
    longestStreakStart: "2026-04-01",
    longestStreakEnd: "2026-04-21",
    currentStreak: 4,
    firstActiveDate: "2026-01-05",
    lastActiveDate: "2026-12-28",
  },
  peakDay: {
    date: "2026-10-12",
    totalTokens: 3_200_000,
    activeSeconds: 21_600,
    sessions: 9,
  },
  peakMonth: {
    month: 10,
    totalTokens: 16_000_000,
    activeDays: 24,
  },
  monthly: Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    totalTokens: (idx + 1) * 1_000_000,
    activeDays: 16,
    activeSeconds: 26_000,
    estimatedCostUsd: 20,
  })),
  heatmap: [{ date: "2026-10-12", totalTokens: 3_200_000, level: 4 }],
  topModels: [
    {
      model: "claude-sonnet-4",
      source: "claude-code",
      totalTokens: 50_000_000,
      share: 0.61,
      estimatedCostUsd: 160,
    },
  ],
  topTools: [
    {
      source: "claude-code",
      label: "Claude Code",
      totalTokens: 55_000_000,
      share: 0.67,
      estimatedCostUsd: 175,
    },
  ],
  distinctModelCount: 4,
  distinctToolCount: 2,
  rhythm: {
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      totalTokens: hour === 14 ? 9_000_000 : 1_000_000,
    })),
    peakHour: 14,
    chronotype: "day_architect",
    weekendShare: 0.22,
  },
  ranking: {
    globalRank: 42,
    totalRankedUsers: 800,
    topPercentile: 5.2,
  },
  arena: {
    level: 6,
    totalScore: 5400,
    achievementsUnlockedInYear: 8,
    highlightedAchievements: [
      {
        code: "streak_14",
        tier: "gold",
        iconKey: "flame",
        awardedAt: "2026-04-14T00:00:00.000Z",
      },
      {
        code: "unknown_code",
        tier: "silver",
        iconKey: "unknown_icon",
        awardedAt: "2026-05-01T00:00:00.000Z",
      },
    ],
  },
  persona: "cache_alchemist",
  comparisons: {
    novelEquivalents: 63.1,
    codeLinesEstimated: 1_120_000,
    cacheSavedTokens: 22_000_000,
  },
};

describe("AnnualStoryDeck", () => {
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

  function buttonWithText(text: string) {
    return Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(text),
    ) as HTMLButtonElement;
  }

  it("navigates across all 6 slides via buttons, tabs, keyboard, and replay", () => {
    const onThemeChange = vi.fn();
    const onViewAllCards = vi.fn();
    const onOpenShareStudio = vi.fn();

    act(() => {
      root.render(
        <AnnualStoryDeck
          summary={baseSummary}
          theme="newyear"
          locale="en"
          onThemeChange={onThemeChange}
          onViewAllCards={onViewAllCards}
          onOpenShareStudio={onOpenShareStudio}
        />,
      );
    });

    const deck = () =>
      container.querySelector('[data-slot="annual-story-deck"]');
    expect(deck()?.getAttribute("data-slide")).toBe("cover");
    expect(container.textContent).toContain("82M");

    // Step through slides 2 -> 6 via Next button
    act(() => {
      buttonWithText("annual.story.next").click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("scale");

    act(() => {
      buttonWithText("annual.story.next").click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("time");

    act(() => {
      buttonWithText("annual.story.next").click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("arsenal");

    act(() => {
      buttonWithText("annual.story.next").click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("rhythm");
    expect(container.textContent).toContain(
      "achievements.items.streak_14.title",
    );
    expect(container.textContent).toContain("unknown_code");

    act(() => {
      buttonWithText("annual.story.next").click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("finale");

    // Trigger finale CTAs
    act(() => {
      buttonWithText("annual.story.finale.exportCardCta").click();
    });
    expect(onOpenShareStudio).toHaveBeenCalledTimes(1);

    act(() => {
      buttonWithText("annual.story.finale.exploreBentoCta").click();
    });
    expect(onViewAllCards).toHaveBeenCalledTimes(1);

    // Keyboard navigation left/right
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    });
    expect(deck()?.getAttribute("data-slide")).toBe("rhythm");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    });
    expect(deck()?.getAttribute("data-slide")).toBe("finale");

    // Keyboard events inside inputs should be ignored
    const input = document.createElement("input");
    container.appendChild(input);
    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
    });
    expect(deck()?.getAttribute("data-slide")).toBe("finale");

    // Replay returns to cover
    act(() => {
      buttonWithText("annual.story.replay").click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("cover");

    // Direct tab jump + theme switcher
    const tab3 = container.querySelector(
      'button[aria-label="annual.story.goToSlide(index=3)"]',
    ) as HTMLButtonElement;
    act(() => {
      tab3.click();
    });
    expect(deck()?.getAttribute("data-slide")).toBe("time");

    const auroraBtn = container.querySelector(
      'button[aria-label="annual.themes.aurora"]',
    ) as HTMLButtonElement;
    act(() => {
      auroraBtn.click();
    });
    expect(onThemeChange).toHaveBeenCalledWith("aurora");
  });

  it("handles unranked and zero-achievement fallback copy gracefully", () => {
    const quietSummary: AnnualSummaryData = {
      ...baseSummary,
      ranking: { globalRank: null, totalRankedUsers: 0, topPercentile: null },
      arena: {
        level: 1,
        totalScore: 0,
        achievementsUnlockedInYear: 0,
        highlightedAchievements: [],
      },
      rhythm: {
        ...baseSummary.rhythm,
        peakHour: null,
      },
      totals: {
        ...baseSummary.totals,
        estimatedCostUsd: null,
      },
      peakDay: null,
      peakMonth: null,
    };

    act(() => {
      root.render(
        <AnnualStoryDeck
          summary={quietSummary}
          theme="paper"
          locale="en"
          onThemeChange={vi.fn()}
          onViewAllCards={vi.fn()}
          onOpenShareStudio={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("annual.story.cover.unrankedBadge");

    const tab5 = container.querySelector(
      'button[aria-label="annual.story.goToSlide(index=5)"]',
    ) as HTMLButtonElement;
    act(() => {
      tab5.click();
    });
    expect(container.textContent).toContain(
      "annual.story.rhythm.noAchievementsYear(year=2026)",
    );
  });
});
