import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  notFound: vi.fn(),
  redirect: vi.fn(),
  getOptionalSession: vi.fn(),
  getAdminSession: vi.fn(),
  isUserIdAdmin: vi.fn(),
  isEnvAdmin: vi.fn(),
  findUniqueUser: vi.fn(),
  formatDateTime: vi.fn(),
  getUsageDashboardData: vi.fn(),
  getActivityHeatmap365: vi.fn(),
  getFilterOptions: vi.fn(),
  getTranslations: vi.fn(
    async () => (key: string, values?: Record<string, string>) => {
      if (key === "title") return "User Dashboard";
      if (key === "noSyncYet") return "No sync yet";
      if (key === "lastSynced")
        return `Last synced ${values?.value ?? ""}`.trim();
      if (key === "emptyDescription")
        return `No data for @${values?.username ?? ""}`;
      return key;
    },
  ),
  AdminUserUsageBanner: vi.fn(
    ({ targetUser }: { targetUser: { id: string; username: string } }) =>
      React.createElement("div", {
        "data-slot": "admin-user-usage-banner",
        "data-target-user": targetUser.username,
      }),
  ),
  AppShell: vi.fn(
    ({ children }: { children: React.ReactNode } & Record<string, unknown>) =>
      React.createElement("div", { "data-slot": "app-shell" }, children),
  ),
  BreakdownGrid: vi.fn((_props: Record<string, unknown>) =>
    React.createElement("div", { "data-slot": "breakdown-grid" }),
  ),
  FiltersBar: vi.fn((_props: Record<string, unknown>) =>
    React.createElement("div", { "data-slot": "filters-bar" }),
  ),
  KpiGrid: vi.fn(() => React.createElement("div", { "data-slot": "kpi-grid" })),
  UsagePageShell: vi.fn(({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-slot": "page-shell" }, children),
  ),
  SessionsSection: vi.fn(() =>
    React.createElement("div", { "data-slot": "sessions-section" }),
  ),
  ToolModelOverviewSection: vi.fn(() =>
    React.createElement("div", { "data-slot": "tool-model-overview-section" }),
  ),
  UsageVisualizationCard: vi.fn(() =>
    React.createElement("div", { "data-slot": "usage-visualization-card" }),
  ),
}));

vi.mock("next/navigation", () => ({
  notFound: mocks.notFound,
  redirect: mocks.redirect,
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) =>
    React.createElement("a", { href }, children),
}));

vi.mock("next-intl/server", () => ({
  getTranslations: mocks.getTranslations,
}));

vi.mock("@/components/admin/admin-user-usage-banner", () => ({
  AdminUserUsageBanner: mocks.AdminUserUsageBanner,
}));

vi.mock("@/components/app/app-shell", () => ({
  AppShell: mocks.AppShell,
}));

vi.mock("@/components/usage/breakdown-grid", () => ({
  BreakdownGrid: mocks.BreakdownGrid,
}));

vi.mock("@/components/usage/filters-bar", () => ({
  FiltersBar: mocks.FiltersBar,
}));

vi.mock("@/components/usage/kpi-grid", () => ({
  KpiGrid: mocks.KpiGrid,
}));

vi.mock("@/components/usage/page-shell", () => ({
  UsagePageShell: mocks.UsagePageShell,
}));

vi.mock("@/components/usage/sessions-section", () => ({
  SessionsSection: mocks.SessionsSection,
}));

vi.mock("@/components/usage/tool-model-overview-section", () => ({
  ToolModelOverviewSection: mocks.ToolModelOverviewSection,
}));

vi.mock("@/components/usage/usage-visualization-card", () => ({
  UsageVisualizationCard: mocks.UsageVisualizationCard,
}));

vi.mock("@/lib/admin-auth", () => ({
  getAdminSession: mocks.getAdminSession,
  isEnvAdmin: mocks.isEnvAdmin,
  isUserIdAdmin: mocks.isUserIdAdmin,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: mocks.findUniqueUser,
    },
  },
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));

vi.mock("@/lib/social/queries", () => ({
  getActivityHeatmap365: mocks.getActivityHeatmap365,
}));

vi.mock("@/lib/usage/dashboard.server", () => ({
  getUsageDashboardData: mocks.getUsageDashboardData,
}));

vi.mock("@/lib/usage/format", () => ({
  formatDateTime: mocks.formatDateTime,
}));

vi.mock("@/lib/usage/queries", () => ({
  getFilterOptions: mocks.getFilterOptions,
}));

describe("AdminUserUsagePage", () => {
  beforeAll(async () => {
    await import("@/app/[locale]/admin/users/[userId]/usage/page");
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.redirect.mockImplementation(() => {
      throw new Error("NEXT_REDIRECT");
    });
    mocks.notFound.mockImplementation(() => {
      throw new Error("NEXT_NOT_FOUND");
    });

    const adminSession = {
      user: {
        id: "admin-1",
        email: "admin@example.com",
        name: "Admin",
        image: null,
        username: "admin_user",
        usernameAutoAdjusted: false,
      },
    };
    mocks.getOptionalSession.mockResolvedValue(adminSession);
    mocks.getAdminSession.mockResolvedValue(adminSession);
    mocks.isUserIdAdmin.mockResolvedValue(true);
    mocks.isEnvAdmin.mockReturnValue(false);
    mocks.findUniqueUser.mockResolvedValue({
      id: "target-user-1",
      name: "Target Alice",
      username: "target_alice",
      email: "alice@example.com",
      image: null,
      role: "user",
      leaderboardExclusions: [],
    });

    mocks.getActivityHeatmap365.mockResolvedValue([]);
    mocks.getUsageDashboardData.mockResolvedValue({
      preference: {
        locale: "en",
        theme: "system",
        timezone: "Asia/Shanghai",
        projectMode: "hashed",
        publicProfileEnabled: false,
      },
      dashboard: {
        range: {
          from: new Date("2026-03-19T00:00:00.000Z"),
          to: new Date("2026-03-25T23:59:59.999Z"),
          granularity: "day",
          preset: "7d",
          timezone: "Asia/Shanghai",
        },
        filters: {},
        truncated: false,
        overview: {
          totalTokens: { current: 500, previous: 250, delta: 250 },
          inputTokens: { current: 300, previous: 150, delta: 150 },
          outputTokens: { current: 200, previous: 100, delta: 100 },
          reasoningTokens: { current: 0, previous: 0, delta: 0 },
          cachedTokens: { current: 0, previous: 0, delta: 0 },
          cacheCreationTokens: { current: 0, previous: 0, delta: 0 },
          activeSeconds: { current: 120, previous: 60, delta: 60 },
          totalSeconds: { current: 120, previous: 60, delta: 60 },
          sessions: { current: 2, previous: 1, delta: 1 },
          messages: { current: 10, previous: 5, delta: 5 },
          userMessages: { current: 5, previous: 2, delta: 3 },
        },
        tokenTrend: [],
        toolTrend: { series: [], points: [] },
        modelTrend: { series: [], points: [] },
        activityTrend: [],
        hourlyActivityHeatmap: [],
        breakdowns: {
          devices: [],
          tools: [],
          models: [],
          projects: [],
        },
        pricingSummary: {
          currentUsd: 2.5,
          previousUsd: 1.25,
          deltaUsd: 1.25,
          pricedTokens: 500,
          totalTokens: 500,
          coverage: 1,
          pricedModels: 1,
          totalModels: 1,
        },
        modelPricingRows: [],
        sessions: [],
        lastSyncedAt: new Date("2026-03-25T16:00:00.000Z"),
      },
    });
    mocks.getFilterOptions.mockResolvedValue({
      apiKeys: [],
      hasAnyApiKey: false,
      devices: [],
      sources: [],
      models: [],
      projects: [],
    });
    mocks.formatDateTime.mockReturnValue("2026-03-26 00:00");
  });

  it("redirects unauthenticated visitors to login", async () => {
    mocks.getOptionalSession.mockResolvedValueOnce(null);
    const { default: AdminUserUsagePage } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    await expect(
      AdminUserUsagePage({
        params: Promise.resolve({ locale: "zh", userId: "target-user-1" }),
      }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mocks.redirect).toHaveBeenCalledWith("/zh/login");
    expect(mocks.getUsageDashboardData).not.toHaveBeenCalled();
  });

  it("returns 404 for non-admin sessions and does not leak target username in metadata", async () => {
    mocks.getAdminSession.mockResolvedValue(null);
    mocks.isUserIdAdmin.mockResolvedValue(false);
    const { default: AdminUserUsagePage, generateMetadata } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    const metadata = await generateMetadata({
      params: Promise.resolve({ locale: "en", userId: "target-user-1" }),
    });
    expect(metadata.title).toBe("User Dashboard | Token Arena");
    expect(mocks.findUniqueUser).not.toHaveBeenCalled();

    await expect(
      AdminUserUsagePage({
        params: Promise.resolve({ locale: "en", userId: "target-user-1" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");

    expect(mocks.getUsageDashboardData).not.toHaveBeenCalled();
  });

  it("returns 404 when the target user does not exist", async () => {
    mocks.findUniqueUser.mockResolvedValueOnce(null);
    const { default: AdminUserUsagePage } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    await expect(
      AdminUserUsagePage({
        params: Promise.resolve({ locale: "en", userId: "missing-user" }),
      }),
    ).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("renders full target dashboard with admin basePath and omits personal share/CLI controls", async () => {
    const { default: AdminUserUsagePage, generateMetadata } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    const metadata = await generateMetadata({
      params: Promise.resolve({ locale: "en", userId: "target-user-1" }),
    });
    expect(metadata.title).toBe("@target_alice · User Dashboard | Token Arena");

    const markup = renderToStaticMarkup(
      await AdminUserUsagePage({
        params: Promise.resolve({ locale: "en", userId: "target-user-1" }),
        searchParams: Promise.resolve({
          preset: "30d",
          model: ["gpt-5.4"],
          source: "codex",
        }),
      }),
    );

    const expectedBasePath = "/admin/users/target-user-1/usage";

    expect(mocks.getUsageDashboardData).toHaveBeenCalledWith({
      userId: "target-user-1",
      query: expect.objectContaining({
        preset: "30d",
        model: ["gpt-5.4"],
        source: ["codex"],
      }),
    });
    expect(mocks.getFilterOptions).toHaveBeenCalledWith("target-user-1", {
      range: expect.objectContaining({
        from: expect.any(Date),
        to: expect.any(Date),
      }),
      selectedFilters: {},
    });
    expect(mocks.getActivityHeatmap365).toHaveBeenCalledWith({
      userId: "target-user-1",
      timezone: "Asia/Shanghai",
    });

    expect(mocks.AdminUserUsageBanner).toHaveBeenCalledWith(
      expect.objectContaining({
        isViewingSelf: false,
        targetUser: expect.objectContaining({
          id: "target-user-1",
          username: "target_alice",
          publicProfileEnabled: false,
        }),
      }),
      undefined,
    );
    expect(mocks.FiltersBar).toHaveBeenCalledWith(
      expect.objectContaining({
        basePath: expectedBasePath,
      }),
      undefined,
    );
    const filtersBarProps = mocks.FiltersBar.mock.calls[0]?.[0];
    expect(filtersBarProps?.cliSetupSlot).toBeUndefined();
    expect(filtersBarProps?.shareSlot).toBeUndefined();

    expect(mocks.ToolModelOverviewSection).toHaveBeenCalledWith(
      expect.objectContaining({ basePath: expectedBasePath }),
      undefined,
    );
    expect(mocks.BreakdownGrid).toHaveBeenCalledWith(
      expect.objectContaining({
        basePath: expectedBasePath,
        dimensions: ["devices", "projects"],
      }),
      undefined,
    );
    expect(mocks.AppShell).toHaveBeenCalledWith(
      expect.objectContaining({
        viewer: expect.objectContaining({ id: "admin-1" }),
      }),
      undefined,
    );
    const appShellProps = mocks.AppShell.mock.calls[0]?.[0];
    expect(appShellProps?.usageReportShareData).toBeUndefined();

    expect(markup).toContain('data-slot="admin-user-usage-banner"');
    expect(markup).toContain('data-slot="kpi-grid"');
    expect(markup).toContain('data-slot="usage-visualization-card"');
    expect(markup).toContain('data-slot="sessions-section"');
  });

  it("renders filtered empty state pointing back to the admin user route", async () => {
    const data = await mocks.getUsageDashboardData();
    mocks.getUsageDashboardData.mockResolvedValueOnce({
      ...data,
      dashboard: {
        ...data.dashboard,
        filters: { model: ["gpt-5.4"] },
        overview: {
          ...data.dashboard.overview,
          totalTokens: { current: 0, previous: 0, delta: 0 },
          sessions: { current: 0, previous: 0, delta: 0 },
        },
      },
    });
    const { default: AdminUserUsagePage } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    const markup = renderToStaticMarkup(
      await AdminUserUsagePage({
        params: Promise.resolve({ locale: "en", userId: "target-user-1" }),
        searchParams: Promise.resolve({ preset: "30d", model: "gpt-5.4" }),
      }),
    );

    expect(markup).toContain("filteredEmptyTitle");
    expect(markup).toContain(
      'href="/admin/users/target-user-1/usage?preset=30d"',
    );
  });

  it("renders admin empty state instead of CLI onboarding when target user has no data", async () => {
    const data = await mocks.getUsageDashboardData();
    mocks.getUsageDashboardData.mockResolvedValueOnce({
      ...data,
      dashboard: {
        ...data.dashboard,
        overview: {
          ...data.dashboard.overview,
          totalTokens: { current: 0, previous: 0, delta: 0 },
          sessions: { current: 0, previous: 0, delta: 0 },
        },
      },
    });
    const { default: AdminUserUsagePage } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    const markup = renderToStaticMarkup(
      await AdminUserUsagePage({
        params: Promise.resolve({ locale: "en", userId: "target-user-1" }),
        searchParams: Promise.resolve({ preset: "7d" }),
      }),
    );

    expect(markup).toContain("emptyTitle");
    expect(markup).toContain("No data for @target_alice");
  });

  it("redirects back to the clean admin user usage route on invalid date range", async () => {
    const { InvalidDateRangeError } = await import("@/lib/usage/date-range");
    mocks.getUsageDashboardData.mockRejectedValueOnce(
      new InvalidDateRangeError(),
    );
    const { default: AdminUserUsagePage } = await import(
      "@/app/[locale]/admin/users/[userId]/usage/page"
    );

    await expect(
      AdminUserUsagePage({
        params: Promise.resolve({ locale: "zh", userId: "target-user-1" }),
        searchParams: Promise.resolve({
          preset: "custom",
          from: "2026-03-25",
          to: "2026-03-24T10:00:00Z",
        }),
      }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mocks.redirect).toHaveBeenCalledWith(
      "/zh/admin/users/target-user-1/usage",
    );
  });
});
