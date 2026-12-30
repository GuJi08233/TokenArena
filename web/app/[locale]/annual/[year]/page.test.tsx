import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualCardTheme, AnnualSummaryData } from "@/lib/annual/types";

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
  setRequestLocale: vi.fn(),
  getOptionalSession: vi.fn(),
  redirectIfUsernameSetupNeeded: vi.fn(),
  getDefaultAnnualSummaryYear: vi.fn(() => 2026),
  parseAnnualSummaryYear: vi.fn((raw: string) =>
    /^\d{4}$/.test(raw) && Number(raw) >= 2024 && Number(raw) <= 2026
      ? Number(raw)
      : null,
  ),
  parseAnnualCardTheme: vi.fn(
    (raw?: string): AnnualCardTheme =>
      raw === "aurora" ||
      raw === "obsidian" ||
      raw === "paper" ||
      raw === "indigo"
        ? raw
        : "newyear",
  ),
  getAnnualSummaryForUser: vi.fn(),
  AnnualSummaryExperience: vi.fn(
    (props: {
      summary: AnnualSummaryData;
      isOwner: boolean;
      locale: string;
      appOrigin: string;
      initialTheme?: AnnualCardTheme;
    }) =>
      React.createElement("div", {
        "data-slot": "annual-summary-experience",
        "data-year": props.summary.year,
        "data-owner": String(props.isOwner),
        "data-locale": props.locale,
        "data-origin": props.appOrigin,
        "data-theme": props.initialTheme ?? "",
      }),
  ),
  container: ({
    children,
    href,
  }: {
    children?: React.ReactNode;
    href?: string;
  }) =>
    React.createElement(href ? "a" : "div", href ? { href } : null, children),
}));

function translator(namespace?: string) {
  return (key: string, values?: Record<string, unknown>) => {
    const path = namespace ? `${namespace}.${key}` : key;
    if (!values) {
      return path;
    }
    const pairs = Object.entries(values)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(",");
    return `${path}(${pairs})`;
  };
}

vi.mock("next/navigation", () => ({
  notFound: mocks.notFound,
}));
vi.mock("next-intl", () => ({
  hasLocale: (locales: readonly string[], locale: string) =>
    locales.includes(locale),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: vi.fn(async (input: { namespace?: string }) =>
    translator(input?.namespace),
  ),
  setRequestLocale: mocks.setRequestLocale,
}));
vi.mock("@/i18n/navigation", () => ({
  Link: mocks.container,
}));
vi.mock("@/components/annual/annual-summary-experience", () => ({
  AnnualSummaryExperience: mocks.AnnualSummaryExperience,
}));
vi.mock("@/components/app/app-shell", () => ({
  AppShell: mocks.container,
}));
vi.mock("@/components/ui/badge", () => ({
  Badge: mocks.container,
}));
vi.mock("@/components/ui/button", () => ({
  Button: mocks.container,
}));
vi.mock("@/components/ui/card", () => ({
  Card: mocks.container,
  CardContent: mocks.container,
}));
vi.mock("@/lib/account-setup", () => ({
  redirectIfUsernameSetupNeeded: mocks.redirectIfUsernameSetupNeeded,
}));
vi.mock("@/lib/annual", () => ({
  getDefaultAnnualSummaryYear: mocks.getDefaultAnnualSummaryYear,
  parseAnnualCardTheme: mocks.parseAnnualCardTheme,
  parseAnnualSummaryYear: mocks.parseAnnualSummaryYear,
}));
vi.mock("@/lib/annual/queries", () => ({
  getAnnualSummaryForUser: mocks.getAnnualSummaryForUser,
}));
vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/site-url", () => ({
  getAppOrigin: () => "https://token.example.com",
  resolveAppLocale: (value: string) => (value === "zh" ? "zh" : "en"),
}));

import AnnualYearPage, { generateMetadata } from "./page";

function sampleSummary(year = 2026): AnnualSummaryData {
  return {
    year,
    generatedAt: "2026-12-30T00:00:00.000Z",
    isYearInProgress: true,
    totalDaysInYear: 365,
    elapsedDays: 364,
    availableYears: [2026, 2025],
    hasData: true,
    user: {
      id: "user-1",
      username: "alice",
      name: "Alice",
      image: null,
      bio: null,
      publicProfileEnabled: true,
    },
    totals: {
      totalTokens: 12_345_678,
      inputTokens: 8_000_000,
      outputTokens: 2_345_678,
      reasoningTokens: 1_000_000,
      cachedTokens: 2_000_000,
      cacheCreationTokens: 500_000,
      estimatedCostUsd: 88.5,
      activeDays: 210,
      activeRatio: 0.57,
      totalActiveSeconds: 180_000,
      totalSessions: 420,
      totalMessages: 5200,
      totalUserMessages: 2100,
      cacheHitRate: 0.25,
      reasoningShare: 0.08,
      outputShare: 0.19,
    },
    streaks: {
      longestStreak: 31,
      longestStreakStart: "2026-06-01",
      longestStreakEnd: "2026-07-01",
      currentStreak: 5,
      firstActiveDate: "2026-01-03",
      lastActiveDate: "2026-12-30",
    },
    peakDay: null,
    peakMonth: null,
    monthly: [],
    heatmap: [],
    topModels: [],
    topTools: [],
    distinctModelCount: 4,
    distinctToolCount: 2,
    rhythm: {
      hourly: [],
      peakHour: 22,
      chronotype: "night_owl",
      weekendShare: 0.25,
    },
    ranking: {
      globalRank: 12,
      totalRankedUsers: 500,
      topPercentile: 3,
    },
    arena: {
      level: 5,
      totalScore: 2200,
      achievementsUnlockedInYear: 6,
      highlightedAchievements: [],
    },
    persona: "night_voyager",
    comparisons: {
      novelEquivalents: 120,
      codeLinesEstimated: 50_000,
      cacheSavedTokens: 2_000_000,
    },
  };
}

describe("AnnualYearPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOptionalSession.mockResolvedValue(null);
    mocks.getAnnualSummaryForUser.mockResolvedValue(sampleSummary());
  });

  it("calls notFound on unsupported locales and invalid years", async () => {
    await expect(
      AnnualYearPage({
        params: Promise.resolve({ locale: "de", year: "2026" }),
      }),
    ).rejects.toThrow("notFound");

    await expect(
      AnnualYearPage({
        params: Promise.resolve({ locale: "en", year: "1999" }),
      }),
    ).rejects.toThrow("notFound");

    await expect(
      AnnualYearPage({
        params: Promise.resolve({ locale: "en", year: "not-a-year" }),
      }),
    ).rejects.toThrow("notFound");
  });

  it("renders a clean sign-in gate for guests", async () => {
    const markup = renderToStaticMarkup(
      await AnnualYearPage({
        params: Promise.resolve({ locale: "en", year: "2026" }),
      }),
    );

    expect(mocks.setRequestLocale).toHaveBeenCalledWith("en");
    expect(mocks.getAnnualSummaryForUser).not.toHaveBeenCalled();
    expect(markup).toContain("annual.guest.gateTitle(year=2026)");
    expect(markup).toContain('href="/login"');
    expect(markup).toContain('href="/leaderboard"');
  });

  it("renders AnnualSummaryExperience for authenticated users with parsed theme", async () => {
    const user = {
      id: "user-1",
      email: "alice@example.com",
      name: "Alice",
      image: null,
      username: "alice",
      usernameAutoAdjusted: false,
    };
    mocks.getOptionalSession.mockResolvedValue({ user });

    const markup = renderToStaticMarkup(
      await AnnualYearPage({
        params: Promise.resolve({ locale: "zh", year: "2026" }),
        searchParams: Promise.resolve({ theme: "aurora" }),
      }),
    );

    expect(mocks.redirectIfUsernameSetupNeeded).toHaveBeenCalledWith(
      "zh",
      user,
    );
    expect(mocks.getAnnualSummaryForUser).toHaveBeenCalledWith({
      userId: "user-1",
      year: 2026,
    });
    expect(markup).toContain('data-slot="annual-summary-experience"');
    expect(markup).toContain('data-owner="true"');
    expect(markup).toContain('data-locale="zh"');
    expect(markup).toContain('data-origin="https://token.example.com"');
    expect(markup).toContain('data-theme="aurora"');
  });

  it("calls notFound when the authenticated user's summary is missing", async () => {
    mocks.getOptionalSession.mockResolvedValue({
      user: {
        id: "ghost",
        email: "ghost@example.com",
        username: "ghost",
      },
    });
    mocks.getAnnualSummaryForUser.mockResolvedValue(null);

    await expect(
      AnnualYearPage({
        params: Promise.resolve({ locale: "en", year: "2026" }),
      }),
    ).rejects.toThrow("notFound");
  });

  it("exports non-indexed personal studio metadata", async () => {
    const metadata = await generateMetadata({
      params: Promise.resolve({ locale: "en", year: "2025" }),
    });

    expect(metadata).toEqual({
      title: "annual.meta.personalTitle(year=2025)",
      description: "annual.meta.personalDescription(year=2025)",
      robots: {
        index: false,
        follow: false,
      },
    });

    const fallbackMetadata = await generateMetadata({
      params: Promise.resolve({ locale: "zh", year: "invalid" }),
    });
    expect(fallbackMetadata.title).toBe("annual.meta.personalTitle(year=2026)");
  });
});
