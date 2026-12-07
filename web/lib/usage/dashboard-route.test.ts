import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  getUsageDashboardData: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/usage/dashboard.server", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/usage/dashboard.server")>();
  return {
    ...actual,
    getUsageDashboardData: mocks.getUsageDashboardData,
  };
});

import { GET } from "@/app/api/usage/dashboard/route";
import {
  resetUsageReadRateLimiters,
  USAGE_DASHBOARD_RATE_LIMIT,
} from "@/lib/usage/dashboard.server";
import { InvalidDateRangeError } from "@/lib/usage/date-range";

function buildMockDashboard(overrides: Record<string, unknown> = {}) {
  return {
    dashboard: {
      truncated: false,
      range: {
        from: new Date("2026-09-01T00:00:00.000Z"),
        to: new Date("2026-09-23T00:00:00.000Z"),
        granularity: "day",
        preset: "30d",
        timezone: "UTC",
      },
      overview: {},
      tokenTrend: [],
      activityTrend: [],
      hourlyActivityHeatmap: [],
      breakdowns: {},
      pricingSummary: {},
      modelPricingRows: [],
      sessions: [],
      sessionListTotalCount: 0,
      lastSyncedAt: null,
      ...overrides,
    },
  };
}

describe("usage dashboard route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUsageReadRateLimiters();
  });

  it("tells API clients when dashboard figures are incomplete and sets Cache-Control: no-store", async () => {
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getUsageDashboardData.mockResolvedValue(
      buildMockDashboard({
        truncated: true,
        sessionListTotalCount: 42,
        range: {
          from: new Date("2026-09-01T00:00:00.000Z"),
          to: new Date("2026-09-23T00:00:00.000Z"),
          granularity: "day",
          preset: "custom",
          timezone: "UTC",
        },
      }),
    );

    const response = await GET(
      new Request("http://localhost:3000/api/usage/dashboard"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      truncated: true,
      sessionListTotalCount: 42,
    });
  });

  it("parses repeated multi-select filter parameters into arrays", async () => {
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getUsageDashboardData.mockResolvedValue(buildMockDashboard());

    const response = await GET(
      new Request(
        "http://localhost:3000/api/usage/dashboard?preset=30d&model=gpt-5&model=claude-sonnet-4&source=snow-app&source=codex",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getUsageDashboardData).toHaveBeenLastCalledWith({
      userId: "user-1",
      query: expect.objectContaining({
        preset: "30d",
        model: ["gpt-5", "claude-sonnet-4"],
        source: ["snow", "codex"],
      }),
    });
  });

  it("returns 400 when custom range is inverted after timezone resolution", async () => {
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getUsageDashboardData.mockRejectedValue(new InvalidDateRangeError());

    const response = await GET(
      new Request(
        "http://localhost:3000/api/usage/dashboard?preset=custom&from=2026-03-26&to=2026-03-25T10:00:00.000Z",
      ),
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toMatchObject({
      error: "INVALID_QUERY",
    });
  });

  it("rate limits excessive per-user dashboard requests with 429 and Cache-Control: no-store", async () => {
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getUsageDashboardData.mockResolvedValue(buildMockDashboard());

    for (let i = 0; i < USAGE_DASHBOARD_RATE_LIMIT.limit; i += 1) {
      const response = await GET(
        new Request("http://localhost:3000/api/usage/dashboard"),
      );
      expect(response.status).toBe(200);
    }

    const blocked = await GET(
      new Request("http://localhost:3000/api/usage/dashboard"),
    );

    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("cache-control")).toBe("no-store");
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(
      1,
    );
    await expect(blocked.json()).resolves.toMatchObject({
      error: "RATE_LIMITED",
    });
  });
});
