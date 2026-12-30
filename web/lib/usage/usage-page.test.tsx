import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  redirect: vi.fn(),
  getSessionOrRedirect: vi.fn(),
  isUserIdAdmin: vi.fn(),
  formatDateTime: vi.fn(),
  getUsageDashboardData: vi.fn(),
  getActivityHeatmap365: vi.fn(),
  getFilterOptions: vi.fn(),
  getTranslations: vi.fn(
    async () => (key: string, values?: Record<string, string>) => {
      if (key === "overviewTitle") return "Overview";
      if (key === "noSyncYet") return "No sync yet";
      if (key === "lastSynced")
        return `Last synced ${values?.value ?? ""}`.trim();
      return key;
    },
  ),
  AdminUserSwitcher: vi.fn(() =>
    React.createElement("div", { "data-slot": "admin-user-switcher" }),
  ),
  AppShell: vi.fn(({ children }: { children: React.ReactNode }) =>
    React.createElement("div", { "data-slot": "app-shell" }, children),
  ),
  BreakdownGrid: vi.fn(() =>
    React.createElement("div", { "data-slot": "breakdown-grid" }),
  ),
  CliSetupSteps: vi.fn(() =>
    React.createElement("div", { "data-slot": "cli-setup-steps" }),
  ),
  EmptyState: vi.fn(() =>
    React.createElement("div", { "data-slot": "empty-state" }),
  ),
  FiltersBar: vi.fn(
    ({
      shareSlot,
      cliSetupSlot,
      adminSlot,
    }: {
      shareSlot?: React.ReactNode;
      cliSetupSlot?: React.ReactNode;
      adminSlot?: React.ReactNode;
    }) =>
      React.createElement(
        "div",
        { "data-slot": "filters-bar" },
        cliSetupSlot ?? null,
        shareSlot ?? null,
        adminSlot ?? null,
      ),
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
  UsageShareMenu: vi.fn(() =>
    React.createElement("div", { "data-slot": "usage-share-menu" }),
  ),
  UsageVisualizationCard: vi.fn(() =>
    React.createElement("div", { "data-slot": "usage-visualization-card" }),
  ),
}));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
}));

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) =>
    React.createElement("a", { href }, children),
}));

vi.mock("next-intl/server", () => ({
  getTranslations: mocks.getTranslations,
}));

vi.mock("@/components/admin/admin-user-switcher", () => ({
  AdminUserSwitcher: mocks.AdminUserSwitcher,
}));

vi.mock("@/components/annual/annual-new-year-banner", () => ({
  AnnualNewYearBanner: ({ year }: { year: number }) =>
    React.createElement("div", {
      "data-slot": "annual-new-year-banner",
      "data-year": year,
    }),
}));

vi.mock("@/lib/annual", () => ({
  getDefaultAnnualSummaryYear: () => 2026,
}));

vi.mock("@/components/app/app-shell", () => ({
  AppShell: mocks.AppShell,
}));

vi.mock("@/lib/social/queries", () => ({
  getActivityHeatmap365: mocks.getActivityHeatmap365,
}));

vi.mock("@/components/usage/breakdown-grid", () => ({
  BreakdownGrid: mocks.BreakdownGrid,
}));

vi.mock("@/components/usage/cli-setup-steps", () => ({
  CliSetupSteps: mocks.CliSetupSteps,
}));

vi.mock("@/components/usage/empty-state", () => ({
  EmptyState: mocks.EmptyState,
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

vi.mock("@/components/usage/usage-share-menu", () => ({
  UsageShareMenu: mocks.UsageShareMenu,
}));

vi.mock("@/components/usage/usage-visualization-card", () => ({
  UsageVisualizationCard: mocks.UsageVisualizationCard,
}));

vi.mock("@/lib/admin-auth", () => ({
  isUserIdAdmin: mocks.isUserIdAdmin,
}));

vi.mock("@/lib/session", () => ({
  getSessionOrRedirect: mocks.getSessionOrRedirect,
}));

vi.mock("@/lib/site-url", () => ({
  getAppOrigin: () => "https://token.yishiguji.com",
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

describe("UsagePage", () => {
  // 首次加载页面要转换整棵依赖树，全量并行时会超过单个用例 5 秒的超时；
  // 超时的用例还会在后台继续渲染，吃掉下一个用例的 mock。
  beforeAll(async () => {
    await import("@/app/[locale]/usage/page");
  }, 60_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isUserIdAdmin.mockResolvedValue(false);
    mocks.getSessionOrRedirect.mockResolvedValue({
      user: {
        id: "user_123",
        email: "user@example.com",
        username: "test_user",
      },
    });
    const range = {
      from: new Date("2026-03-19T00:00:00.000Z"),
      to: new Date("2026-03-25T23:59:59.999Z"),
      granularity: "day",
      preset: "7d",
      timezone: "Asia/Shanghai",
    };
    const overview = {
      totalTokens: { current: 1, previous: 0, delta: 1 },
      inputTokens: { current: 1, previous: 0, delta: 1 },
      outputTokens: { current: 0, previous: 0, delta: 0 },
      reasoningTokens: { current: 0, previous: 0, delta: 0 },
      cachedTokens: { current: 0, previous: 0, delta: 0 },
      cacheCreationTokens: { current: 0, previous: 0, delta: 0 },
      activeSeconds: { current: 0, previous: 0, delta: 0 },
      totalSeconds: { current: 0, previous: 0, delta: 0 },
      sessions: { current: 0, previous: 0, delta: 0 },
      messages: { current: 0, previous: 0, delta: 0 },
      userMessages: { current: 0, previous: 0, delta: 0 },
    };
    const tokenTrend = [
      {
        label: "2026-03-24",
        start: "2026-03-24T00:00:00.000Z",
        totalTokens: 120,
        inputTokens: 60,
        outputTokens: 40,
        reasoningTokens: 10,
        cachedTokens: 10,
        cacheCreationTokens: 0,
        estimatedCostUsd: 1.25,
        totalSeconds: 120,
      },
    ];
    const hourlyActivityHeatmap = Array.from(
      { length: 7 * 24 },
      (_, index) => ({
        weekday: Math.floor(index / 24),
        hour: index % 24,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        activeSeconds: 0,
        sessions: 0,
      }),
    );
    mocks.getActivityHeatmap365.mockResolvedValue([]);
    const breakdowns = {
      devices: [],
      tools: [],
      models: [],
      projects: [],
    };
    const pricingSummary = {
      currentUsd: 1.25,
      previousUsd: 0.75,
      deltaUsd: 0.5,
      pricedTokens: 120,
      totalTokens: 120,
      coverage: 1,
      pricedModels: 1,
      totalModels: 1,
    };
    mocks.getUsageDashboardData.mockResolvedValue({
      preference: {
        locale: "en",
        theme: "system",
        timezone: "Asia/Shanghai",
        projectMode: "hashed",
        publicProfileEnabled: true,
      },
      dashboard: {
        range,
        filters: {},
        truncated: false,
        overview,
        tokenTrend,
        toolTrend: { series: [], points: [] },
        modelTrend: { series: [], points: [] },
        activityTrend: [],
        hourlyActivityHeatmap,
        breakdowns,
        pricingSummary,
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

  it("renders the toolbar first, KPIs, visualization with yearly heatmap, breakdowns, and sessions", async () => {
    const { default: UsagePage } = await import("@/app/[locale]/usage/page");

    const markup = renderToStaticMarkup(
      await UsagePage({
        params: Promise.resolve({ locale: "en" }),
        searchParams: Promise.resolve({
          preset: "7d",
          model: ["gpt-5.4", "claude-sonnet-4"],
        }),
      }),
    );

    expect(mocks.getActivityHeatmap365).toHaveBeenCalledWith({
      userId: "user_123",
      timezone: "Asia/Shanghai",
    });
    expect(mocks.getFilterOptions).toHaveBeenCalledWith("user_123", {
      range: expect.objectContaining({
        from: expect.any(Date),
        to: expect.any(Date),
      }),
      selectedFilters: {},
    });
    expect(mocks.UsageVisualizationCard).toHaveBeenCalledWith(
      expect.objectContaining({
        trendData: expect.any(Array),
        toolTrend: expect.objectContaining({ series: [], points: [] }),
        modelTrend: expect.objectContaining({ series: [], points: [] }),
        heatmapData: expect.any(Array),
        yearlyHeatmap: expect.objectContaining({
          locale: "en",
          days: [],
          markdown:
            "![TokenArena Activity](https://token.yishiguji.com/en/u/test_user/activity.svg)",
        }),
      }),
      undefined,
    );
    expect(mocks.ToolModelOverviewSection).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [],
        models: [],
        modelPricingRows: [],
      }),
      undefined,
    );
    expect(mocks.BreakdownGrid).toHaveBeenCalledWith(
      expect.objectContaining({
        dimensions: ["devices", "projects"],
      }),
      undefined,
    );
    expect(mocks.UsageShareMenu).toHaveBeenCalledWith(
      expect.objectContaining({
        username: "test_user",
        publicProfileEnabled: true,
        appUrl: "https://token.yishiguji.com",
        heatmapMarkdown:
          "![TokenArena Activity](https://token.yishiguji.com/en/u/test_user/activity.svg)",
      }),
      undefined,
    );
    expect(mocks.FiltersBar).toHaveBeenCalledWith(
      expect.objectContaining({
        lastSyncedAt: "2026-03-25T16:00:00.000Z",
      }),
      undefined,
    );
    expect(mocks.AppShell).toHaveBeenCalledWith(
      expect.objectContaining({
        viewer: expect.objectContaining({
          id: "user_123",
          username: "test_user",
        }),
      }),
      undefined,
    );
    expect(mocks.SessionsSection).toHaveBeenCalledOnce();
    expect(mocks.getUsageDashboardData).toHaveBeenCalledWith({
      userId: "user_123",
      query: expect.objectContaining({
        preset: "7d",
        model: ["gpt-5.4", "claude-sonnet-4"],
      }),
    });
    expect(mocks.KpiGrid).toHaveBeenCalledWith(
      expect.objectContaining({
        modelPricingRows: [],
      }),
      undefined,
    );

    const filtersIndex = markup.indexOf('data-slot="filters-bar"');
    const kpiIndex = markup.indexOf('data-slot="kpi-grid"');
    const chartIndex = markup.indexOf('data-slot="usage-visualization-card"');
    expect(filtersIndex).toBeGreaterThan(-1);
    expect(kpiIndex).toBeGreaterThan(filtersIndex);
    expect(chartIndex).toBeGreaterThan(kpiIndex);
    expect(markup).toContain('data-slot="usage-share-menu"');
    expect(markup).toContain('data-slot="cli-setup-steps"');
    expect(markup).toContain('data-slot="sessions-section"');
    expect(mocks.EmptyState).not.toHaveBeenCalled();
  });

  it("warns about partial figures and disables report sharing", async () => {
    const data = await mocks.getUsageDashboardData();
    mocks.getUsageDashboardData.mockResolvedValueOnce({
      ...data,
      dashboard: { ...data.dashboard, truncated: true },
    });
    const { default: UsagePage } = await import("@/app/[locale]/usage/page");

    const markup = renderToStaticMarkup(
      await UsagePage({
        params: Promise.resolve({ locale: "en" }),
        searchParams: Promise.resolve({ preset: "7d" }),
      }),
    );

    expect(markup).toContain("partialDataWarning");
    expect(mocks.AppShell).toHaveBeenLastCalledWith(
      expect.objectContaining({ usageReportShareData: null }),
      undefined,
    );
  });

  it("renders a filtered empty state with clear-all link instead of onboarding when filters match no usage", async () => {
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
    const { default: UsagePage } = await import("@/app/[locale]/usage/page");

    const markup = renderToStaticMarkup(
      await UsagePage({
        params: Promise.resolve({ locale: "en" }),
        searchParams: Promise.resolve({ preset: "30d", model: "gpt-5.4" }),
      }),
    );

    expect(markup).toContain("filteredEmptyTitle");
    expect(markup).toContain('href="/usage?preset=30d"');
    expect(mocks.EmptyState).not.toHaveBeenCalled();
  });

  it("redirects to default usage route when custom range resolves as inverted", async () => {
    const { InvalidDateRangeError } = await import("@/lib/usage/date-range");
    mocks.getUsageDashboardData.mockRejectedValueOnce(
      new InvalidDateRangeError(),
    );
    mocks.redirect.mockImplementationOnce(() => {
      throw new Error("NEXT_REDIRECT");
    });
    const { default: UsagePage } = await import("@/app/[locale]/usage/page");

    await expect(
      UsagePage({
        params: Promise.resolve({ locale: "zh" }),
        searchParams: Promise.resolve({
          preset: "custom",
          from: "2026-03-25",
          to: "2026-03-24T10:00:00Z",
        }),
      }),
    ).rejects.toThrow("NEXT_REDIRECT");

    expect(mocks.redirect).toHaveBeenCalledWith("/zh/usage");
  });

  it("shows the quick user inspect switcher in FiltersBar only for admins", async () => {
    mocks.isUserIdAdmin.mockResolvedValueOnce(true);
    const { default: UsagePage } = await import("@/app/[locale]/usage/page");

    const markup = renderToStaticMarkup(
      await UsagePage({
        params: Promise.resolve({ locale: "en" }),
        searchParams: Promise.resolve({ preset: "7d" }),
      }),
    );

    expect(markup).toContain('data-slot="admin-user-switcher"');
    expect(mocks.AdminUserSwitcher).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "inspect" }),
      undefined,
    );
  });
});
