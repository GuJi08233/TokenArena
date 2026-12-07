import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getOptionalSession: vi.fn(),
  getUsagePreference: vi.fn(),
  getFilterOptions: vi.fn(),
  getLastSyncedAt: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getOptionalSession: mocks.getOptionalSession,
}));
vi.mock("@/lib/usage/preferences", () => ({
  getUsagePreference: mocks.getUsagePreference,
}));
vi.mock("@/lib/usage/queries", () => ({
  getFilterOptions: mocks.getFilterOptions,
  getLastSyncedAt: mocks.getLastSyncedAt,
}));

import {
  resetUsageReadRateLimiters,
  USAGE_FILTERS_RATE_LIMIT,
} from "@/lib/usage/dashboard.server";
import { GET } from "./route";

describe("usage filters route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUsageReadRateLimiters();
    mocks.getOptionalSession.mockResolvedValue({ user: { id: "user-1" } });
    mocks.getUsagePreference.mockResolvedValue({ timezone: "Asia/Shanghai" });
    mocks.getFilterOptions.mockResolvedValue({
      apiKeys: [],
      hasAnyApiKey: false,
      devices: [],
      sources: [],
      models: [{ value: "gpt-5.4", label: "gpt-5.4" }],
      projects: [],
    });
    mocks.getLastSyncedAt.mockResolvedValue(new Date("2026-03-26T00:00:00Z"));
  });

  it("returns 401 when unauthenticated", async () => {
    mocks.getOptionalSession.mockResolvedValue(null);
    const response = await GET(
      new Request("http://localhost:3000/api/usage/filters"),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("returns unscoped filter options when no range params are supplied", async () => {
    const response = await GET(
      new Request("http://localhost:3000/api/usage/filters"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getFilterOptions).toHaveBeenCalledWith("user-1", undefined);
    expect(await response.json()).toMatchObject({
      models: [{ value: "gpt-5.4", label: "gpt-5.4" }],
      lastSyncedAt: "2026-03-26T00:00:00.000Z",
    });
  });

  it("scopes filter options to the requested date range", async () => {
    const response = await GET(
      new Request(
        "http://localhost:3000/api/usage/filters?preset=custom&from=2026-03-01&to=2026-03-07",
      ),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getFilterOptions).toHaveBeenCalledWith("user-1", {
      range: expect.objectContaining({
        from: expect.any(Date),
        to: expect.any(Date),
      }),
    });
  });

  it("returns 400 when custom range params are incomplete or inverted", async () => {
    const incomplete = await GET(
      new Request("http://localhost:3000/api/usage/filters?preset=custom"),
    );
    expect(incomplete.status).toBe(400);
    expect(incomplete.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getFilterOptions).not.toHaveBeenCalled();

    const invertedMixed = await GET(
      new Request(
        "http://localhost:3000/api/usage/filters?preset=custom&from=2026-03-26&to=2026-03-25T10:00:00.000Z",
      ),
    );
    expect(invertedMixed.status).toBe(400);
    expect(invertedMixed.headers.get("cache-control")).toBe("no-store");
    expect(mocks.getFilterOptions).not.toHaveBeenCalled();
  });

  it("rate limits excessive per-user filter requests with 429 and Cache-Control: no-store", async () => {
    for (let i = 0; i < USAGE_FILTERS_RATE_LIMIT.limit; i += 1) {
      const response = await GET(
        new Request("http://localhost:3000/api/usage/filters"),
      );
      expect(response.status).toBe(200);
    }

    const blocked = await GET(
      new Request("http://localhost:3000/api/usage/filters"),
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
