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

import { GET } from "./route";

describe("usage filters route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
  });

  it("returns unscoped filter options when no range params are supplied", async () => {
    const response = await GET(
      new Request("http://localhost:3000/api/usage/filters"),
    );

    expect(response.status).toBe(200);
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
    expect(mocks.getFilterOptions).toHaveBeenCalledWith("user-1", {
      range: expect.objectContaining({
        from: expect.any(Date),
        to: expect.any(Date),
      }),
    });
  });

  it("returns 400 when custom range params are incomplete", async () => {
    const response = await GET(
      new Request("http://localhost:3000/api/usage/filters?preset=custom"),
    );
    expect(response.status).toBe(400);
    expect(mocks.getFilterOptions).not.toHaveBeenCalled();
  });
});
