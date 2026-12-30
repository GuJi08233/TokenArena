// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualSummaryData } from "@/lib/annual/types";
import { AnnualSummaryExperience } from "./annual-summary-experience";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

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
    fn.has = () => true;
    return fn;
  },
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({
    href,
    children,
    ...props
  }: {
    href: string;
    children: ReactNode;
  }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({
    push: mocks.push,
  }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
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

vi.mock("next/dynamic", () => ({
  default: () =>
    function MockAnnualShareStudio({
      theme,
      isOwner,
    }: {
      theme: string;
      isOwner: boolean;
    }) {
      return (
        <div
          data-slot="mock-share-studio"
          data-theme={theme}
          data-owner={String(isOwner)}
        >
          Share Studio Ready
        </div>
      );
    },
}));

type ActGlobal = typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

function buildSummary(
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
      username: "alice",
      name: "Alice",
      image: null,
      bio: "AI builder",
      publicProfileEnabled: true,
    },
    totals: {
      totalTokens: 96_000_000,
      inputTokens: 35_000_000,
      outputTokens: 21_000_000,
      reasoningTokens: 12_000_000,
      cachedTokens: 24_000_000,
      cacheCreationTokens: 4_000_000,
      estimatedCostUsd: 310,
      activeDays: 201,
      activeRatio: 0.55,
      totalActiveSeconds: 410_000,
      totalSessions: 390,
      totalMessages: 3400,
      totalUserMessages: 1240,
      cacheHitRate: 0.38,
      reasoningShare: 0.125,
      outputShare: 0.219,
    },
    streaks: {
      longestStreak: 24,
      longestStreakStart: "2026-07-01",
      longestStreakEnd: "2026-07-24",
      currentStreak: 7,
      firstActiveDate: "2026-01-02",
      lastActiveDate: "2026-12-30",
    },
    peakDay: {
      date: "2026-11-11",
      totalTokens: 4_100_000,
      activeSeconds: 24_000,
      sessions: 11,
    },
    peakMonth: { month: 11, totalTokens: 19_000_000, activeDays: 26 },
    monthly: Array.from({ length: 12 }, (_, idx) => ({
      month: idx + 1,
      totalTokens: (idx + 1) * 1_100_000,
      activeDays: 17,
      activeSeconds: 30_000,
      estimatedCostUsd: 25,
    })),
    heatmap: [{ date: "2026-11-11", totalTokens: 4_100_000, level: 4 }],
    topModels: [
      {
        model: "claude-opus-4-1",
        source: "claude-code",
        totalTokens: 60_000_000,
        share: 0.625,
        estimatedCostUsd: 210,
      },
    ],
    topTools: [
      {
        source: "claude-code",
        label: "Claude Code",
        totalTokens: 65_000_000,
        share: 0.677,
        estimatedCostUsd: 225,
      },
    ],
    distinctModelCount: 5,
    distinctToolCount: 3,
    rhythm: {
      hourly: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        totalTokens: hour === 23 ? 11_000_000 : 1_200_000,
      })),
      peakHour: 23,
      chronotype: "night_owl",
      weekendShare: 0.34,
    },
    ranking: {
      globalRank: 12,
      totalRankedUsers: 1000,
      topPercentile: 1.2,
    },
    arena: {
      level: 7,
      totalScore: 8600,
      achievementsUnlockedInYear: 10,
      highlightedAchievements: [
        {
          code: "streak_14",
          tier: "gold",
          iconKey: "flame",
          awardedAt: "2026-07-14T00:00:00.000Z",
        },
      ],
    },
    persona: "marathon_builder",
    comparisons: {
      novelEquivalents: 73.8,
      codeLinesEstimated: 1_440_000,
      cacheSavedTokens: 24_000_000,
    },
    ...overrides,
  };
}

describe("AnnualSummaryExperience", () => {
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
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    delete (globalThis as ActGlobal).IS_REACT_ACT_ENVIRONMENT;
  });

  function buttonWithText(text: string) {
    return Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes(text),
    ) as HTMLButtonElement;
  }

  it("renders owner story, bento cards, lazy share studio, and refreshes via API", async () => {
    const refreshedSummary = buildSummary({
      totals: {
        ...buildSummary().totals,
        totalTokens: 112_000_000,
      },
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => refreshedSummary,
    });
    vi.stubGlobal("fetch", fetchMock);

    act(() => {
      root.render(
        <AnnualSummaryExperience
          summary={buildSummary()}
          isOwner
          locale="en"
          appOrigin="https://token.example.com"
        />,
      );
    });

    expect(container.textContent).toContain(
      "annual.header.ownerTitle(year=2026)",
    );
    expect(
      container.querySelector('[data-slot="annual-story-deck"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-slot="annual-visitor-cta"]'),
    ).toBeNull();

    // Switch to Showcase Cards (Bento Grid)
    act(() => {
      buttonWithText("annual.header.tabs.cards").click();
    });
    expect(
      container.querySelector('[data-slot="annual-bento-grid"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Claude Code");
    expect(container.textContent).toContain("claude-opus-4-1");

    // Switch theme in header & jump to Share Studio
    const auroraBtn = container.querySelector(
      'button[aria-label="annual.themes.aurora"]',
    ) as HTMLButtonElement;
    act(() => {
      auroraBtn.click();
    });
    act(() => {
      buttonWithText("annual.header.tabs.share").click();
    });
    const studio = container.querySelector('[data-slot="mock-share-studio"]');
    expect(studio?.getAttribute("data-theme")).toBe("aurora");

    // Owner clicks Refresh & Replay
    await act(async () => {
      buttonWithText("annual.header.regenerate").click();
    });
    expect(fetchMock).toHaveBeenCalledWith("/api/annual/2026", {
      cache: "no-store",
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith(
      "annual.header.regeneratedToast",
    );
    expect(
      container.querySelector('[data-slot="annual-story-deck"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("112M");

    // Error branch on refresh
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500 });
    await act(async () => {
      buttonWithText("annual.header.regenerate").click();
    });
    expect(mocks.toastError).toHaveBeenCalledWith(
      "annual.header.regenerateError",
    );
  });

  it("renders visitor header, profile link, and bottom CTA when isOwner is false", () => {
    act(() => {
      root.render(
        <AnnualSummaryExperience
          summary={buildSummary({
            isYearInProgress: false,
            topTools: [],
            topModels: [],
            ranking: {
              globalRank: null,
              totalRankedUsers: 0,
              topPercentile: null,
            },
            totals: { ...buildSummary().totals, estimatedCostUsd: null },
          })}
          isOwner={false}
          locale="zh"
          appOrigin="https://token.example.com"
          initialTheme="obsidian"
        />,
      );
    });

    expect(container.textContent).toContain(
      "annual.header.visitorTitle(username=alice,year=2026)",
    );
    expect(container.querySelector('a[href="/u/alice"]')).not.toBeNull();
    expect(
      container.querySelector(
        '[data-slot="annual-visitor-cta"] a[href="/annual"]',
      ),
    ).not.toBeNull();
    expect(buttonWithText("annual.header.regenerate")).toBeUndefined();

    // Switch to bento grid to verify empty tool/model & unranked copy
    act(() => {
      buttonWithText("annual.header.tabs.cards").click();
    });
    expect(container.textContent).toContain("annual.bento.noTools");
    expect(container.textContent).toContain("annual.bento.noModels");
    expect(container.textContent).toContain("annual.bento.notRanked");
  });

  it("renders empty state for both owner and visitor with quick year switch", () => {
    act(() => {
      root.render(
        <AnnualSummaryExperience
          summary={buildSummary({ hasData: false })}
          isOwner
          locale="en"
          appOrigin="https://token.example.com"
        />,
      );
    });

    expect(
      container.querySelector('[data-slot="annual-empty-state"]'),
    ).not.toBeNull();
    expect(container.querySelector('a[href="/usage"]')).not.toBeNull();
    expect(container.querySelector('a[href="/leaderboard"]')).not.toBeNull();

    // Click alternate year chip -> navigates to /annual/2025
    const year2025Button = buttonWithText("2025");
    act(() => {
      year2025Button.click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/annual/2025");

    // Visitor empty state switches to public route
    act(() => {
      root.render(
        <AnnualSummaryExperience
          summary={buildSummary({ hasData: false })}
          isOwner={false}
          locale="en"
          appOrigin="https://token.example.com"
        />,
      );
    });
    expect(container.textContent).toContain(
      "annual.empty.visitorTitle(username=alice,year=2026)",
    );
    act(() => {
      buttonWithText("2025").click();
    });
    expect(mocks.push).toHaveBeenCalledWith("/u/alice/annual/2025");
  });
});
