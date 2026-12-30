import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnualCardTheme, AnnualSummaryData } from "@/lib/annual/types";

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error("notFound");
  }),
  redirect: vi.fn((input: { href: string; locale: string }) => {
    throw new Error(`redirect:${input.locale}:${input.href}`);
  }),
  setRequestLocale: vi.fn(),
  getOptionalSession: vi.fn(),
  isUserIdAdmin: vi.fn(),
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
  getPublicAnnualSummaryByUsername: vi.fn(),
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
        "data-username": props.summary.user.username,
        "data-year": props.summary.year,
        "data-owner": String(props.isOwner),
        "data-locale": props.locale,
        "data-origin": props.appOrigin,
        "data-theme": props.initialTheme ?? "",
      }),
  ),
  container: ({ children }: { children?: React.ReactNode }) =>
    React.createElement("div", null, children),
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
  redirect: mocks.redirect,
}));
vi.mock("@/components/annual/annual-summary-experience", () => ({
  AnnualSummaryExperience: mocks.AnnualSummaryExperience,
}));
vi.mock("@/components/app/app-shell", () => ({
  AppShell: mocks.container,
}));
vi.mock("@/lib/admin-auth", () => ({
  isUserIdAdmin: mocks.isUserIdAdmin,
}));
vi.mock("@/lib/annual", () => ({
  getDefaultAnnualSummaryYear: mocks.getDefaultAnnualSummaryYear,
  parseAnnualCardTheme: mocks.parseAnnualCardTheme,
  parseAnnualSummaryYear: mocks.parseAnnualSummaryYear,
}));
vi.mock("@/lib/annual/queries", () => ({
  getPublicAnnualSummaryByUsername: mocks.getPublicAnnualSummaryByUsername,
}));
vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/site-url", () => ({
  buildAbsoluteUrl: (path: string) => `https://token.example.com${path}`,
  getAppOrigin: () => "https://token.example.com",
  resolveAppLocale: (value: string) => (value === "zh" ? "zh" : "en"),
}));
vi.mock("@/lib/usage/format", () => ({
  formatTokenCount: (value: number) => `${value} tok`,
}));

import PublicAnnualIndexPage, {
  generateMetadata as generatePublicAnnualIndexMetadata,
} from "../page";
import PublicAnnualSummaryPage, { generateMetadata } from "./page";

function samplePublicSummary(
  overrides?: Partial<AnnualSummaryData>,
): AnnualSummaryData {
  return {
    year: 2026,
    generatedAt: "2026-12-30T00:00:00.000Z",
    isYearInProgress: true,
    totalDaysInYear: 365,
    elapsedDays: 364,
    availableYears: [2026],
    hasData: true,
    user: {
      id: "owner-1",
      username: "alice",
      name: "Alice",
      image: null,
      bio: null,
      publicProfileEnabled: true,
    },
    totals: {
      totalTokens: 54_000_000,
      inputTokens: 30_000_000,
      outputTokens: 10_000_000,
      reasoningTokens: 4_000_000,
      cachedTokens: 10_000_000,
      cacheCreationTokens: 0,
      estimatedCostUsd: 120,
      activeDays: 245,
      activeRatio: 0.67,
      totalActiveSeconds: 300_000,
      totalSessions: 610,
      totalMessages: 8_000,
      totalUserMessages: 3_500,
      cacheHitRate: 0.25,
      reasoningShare: 0.07,
      outputShare: 0.18,
    },
    streaks: {
      longestStreak: 42,
      longestStreakStart: "2026-03-01",
      longestStreakEnd: "2026-04-11",
      currentStreak: 12,
      firstActiveDate: "2026-01-02",
      lastActiveDate: "2026-12-30",
    },
    peakDay: null,
    peakMonth: null,
    monthly: [],
    heatmap: [],
    topModels: [],
    topTools: [],
    distinctModelCount: 5,
    distinctToolCount: 3,
    rhythm: {
      hourly: [],
      peakHour: 15,
      chronotype: "day_architect",
      weekendShare: 0.18,
    },
    ranking: {
      globalRank: 4,
      totalRankedUsers: 800,
      topPercentile: 1,
    },
    arena: {
      level: 7,
      totalScore: 8500,
      achievementsUnlockedInYear: 9,
      highlightedAchievements: [],
    },
    persona: "marathon_builder",
    comparisons: {
      novelEquivalents: 540,
      codeLinesEstimated: 200_000,
      cacheSavedTokens: 10_000_000,
    },
    ...overrides,
  };
}

describe("PublicAnnualIndexPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getDefaultAnnualSummaryYear.mockReturnValue(2026);
  });

  it("rejects invalid locales and malformed usernames", async () => {
    await expect(
      PublicAnnualIndexPage({
        params: Promise.resolve({ locale: "ja", username: "alice" }),
      }),
    ).rejects.toThrow("notFound");

    await expect(
      PublicAnnualIndexPage({
        params: Promise.resolve({ locale: "en", username: "!!" }),
      }),
    ).rejects.toThrow("notFound");
  });

  it("redirects canonical usernames to the default year", async () => {
    await expect(
      PublicAnnualIndexPage({
        params: Promise.resolve({ locale: "zh", username: "Alice" }),
      }),
    ).rejects.toThrow("redirect:zh:/u/alice/annual/2026");

    expect(mocks.setRequestLocale).toHaveBeenCalledWith("zh");
  });

  it("exports localized metadata for valid usernames and falls back on invalid usernames", async () => {
    await expect(
      generatePublicAnnualIndexMetadata({
        params: Promise.resolve({ locale: "en", username: "Alice" }),
      }),
    ).resolves.toEqual({
      title: "annual.meta.publicTitle(username=alice,year=2026)",
      description:
        "annual.meta.publicDescriptionEmpty(username=alice,year=2026)",
    });

    await expect(
      generatePublicAnnualIndexMetadata({
        params: Promise.resolve({ locale: "en", username: "!!" }),
      }),
    ).resolves.toEqual({ title: "Token Arena" });
  });
});

describe("PublicAnnualSummaryPage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getOptionalSession.mockResolvedValue(null);
    mocks.isUserIdAdmin.mockResolvedValue(false);
    mocks.getPublicAnnualSummaryByUsername.mockResolvedValue(
      samplePublicSummary(),
    );
  });

  it("calls notFound on invalid locale, username, year, or private/missing summary", async () => {
    await expect(
      PublicAnnualSummaryPage({
        params: Promise.resolve({
          locale: "es",
          username: "alice",
          year: "2026",
        }),
      }),
    ).rejects.toThrow("notFound");

    await expect(
      PublicAnnualSummaryPage({
        params: Promise.resolve({ locale: "en", username: "a", year: "2026" }),
      }),
    ).rejects.toThrow("notFound");

    await expect(
      PublicAnnualSummaryPage({
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2020",
        }),
      }),
    ).rejects.toThrow("notFound");

    mocks.getPublicAnnualSummaryByUsername.mockResolvedValueOnce(null);
    await expect(
      PublicAnnualSummaryPage({
        params: Promise.resolve({
          locale: "en",
          username: "alice",
          year: "2026",
        }),
      }),
    ).rejects.toThrow("notFound");
  });

  it("renders public summary for guests with parsed theme and isOwner=false", async () => {
    const markup = renderToStaticMarkup(
      await PublicAnnualSummaryPage({
        params: Promise.resolve({
          locale: "en",
          username: "Alice",
          year: "2026",
        }),
        searchParams: Promise.resolve({ theme: "obsidian" }),
      }),
    );

    expect(mocks.getPublicAnnualSummaryByUsername).toHaveBeenCalledWith({
      username: "alice",
      year: 2026,
      viewerUserId: null,
      viewerIsAdmin: false,
    });
    expect(markup).toContain('data-slot="annual-summary-experience"');
    expect(markup).toContain('data-username="alice"');
    expect(markup).toContain('data-owner="false"');
    expect(markup).toContain('data-theme="obsidian"');
  });

  it("sets isOwner=true when the signed-in owner views their public URL", async () => {
    mocks.getOptionalSession.mockResolvedValue({
      user: {
        id: "owner-1",
        email: "alice@example.com",
        name: "Alice",
        image: null,
        username: "alice",
        usernameAutoAdjusted: false,
      },
    });

    const markup = renderToStaticMarkup(
      await PublicAnnualSummaryPage({
        params: Promise.resolve({
          locale: "zh",
          username: "alice",
          year: "2026",
        }),
      }),
    );

    expect(markup).toContain('data-owner="true"');
    expect(markup).toContain('data-theme="newyear"');
  });

  it("passes viewerIsAdmin=true when an admin inspects a private annual summary", async () => {
    mocks.getOptionalSession.mockResolvedValue({
      user: {
        id: "admin-1",
        email: "admin@example.com",
        username: "admin",
      },
    });
    mocks.isUserIdAdmin.mockResolvedValue(true);

    await PublicAnnualSummaryPage({
      params: Promise.resolve({
        locale: "en",
        username: "alice",
        year: "2026",
      }),
    });

    expect(mocks.getPublicAnnualSummaryByUsername).toHaveBeenCalledWith({
      username: "alice",
      year: 2026,
      viewerUserId: "admin-1",
      viewerIsAdmin: true,
    });
  });

  it("builds dynamic OG & Twitter metadata for public annual summaries", async () => {
    const metadata = await generateMetadata({
      params: Promise.resolve({
        locale: "en",
        username: "Alice",
        year: "2026",
      }),
      searchParams: Promise.resolve({ theme: "paper" }),
    });

    expect(metadata).toMatchObject({
      title: "annual.meta.publicTitle(username=alice,year=2026)",
      description:
        "annual.meta.publicDescription(username=alice,year=2026,tokens=54000000 tok,days=245,persona=annual.personas.marathon_builder.title)",
      alternates: {
        canonical: "https://token.example.com/en/u/alice/annual/2026",
      },
      openGraph: {
        url: "https://token.example.com/en/u/alice/annual/2026",
        images: [
          expect.objectContaining({
            url: "https://token.example.com/share-cover.png",
          }),
        ],
      },
      twitter: {
        card: "summary_large_image",
        images: ["https://token.example.com/share-cover.png"],
      },
      other: {
        "tokenarena:card-svg":
          "https://token.example.com/en/u/alice/annual/2026/card.svg?theme=paper",
      },
    });
  });

  it("handles empty data, private profiles, and invalid params safely in generateMetadata", async () => {
    mocks.getPublicAnnualSummaryByUsername.mockResolvedValueOnce(
      samplePublicSummary({ hasData: false }),
    );
    const emptyMeta = await generateMetadata({
      params: Promise.resolve({
        locale: "zh",
        username: "alice",
        year: "2026",
      }),
    });
    expect(emptyMeta.description).toBe(
      "annual.meta.publicDescriptionEmpty(username=alice,year=2026)",
    );

    mocks.getPublicAnnualSummaryByUsername.mockResolvedValueOnce(null);
    const privateMeta = await generateMetadata({
      params: Promise.resolve({
        locale: "en",
        username: "alice",
        year: "2026",
      }),
    });
    expect(privateMeta.robots).toEqual({ index: false, follow: false });

    const invalidMeta = await generateMetadata({
      params: Promise.resolve({ locale: "en", username: "!", year: "bad" }),
    });
    expect(invalidMeta).toEqual({ title: "Token Arena" });
  });
});
