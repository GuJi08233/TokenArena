import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireAdminApiSession: vi.fn(),
  listModelPricingCacheEntries: vi.fn(),
  upsertModelPricingCacheEntry: vi.fn(),
  deleteModelPricingCacheEntry: vi.fn(),
  invalidateLeaderboardSnapshots: vi.fn(),
  resolveAndCacheModels: vi.fn(),
  testPricingAiConnection: vi.fn(),
  getRuntimeSettings: vi.fn(),
  prisma: {
    usageBucket: { findMany: vi.fn() },
    usageSession: { findMany: vi.fn() },
  },
}));

vi.mock("@/lib/admin-auth", () => ({
  requireAdminApiSession: mocks.requireAdminApiSession,
}));

vi.mock("@/lib/pricing/model-price-table", () => ({
  listModelPricingCacheEntries: mocks.listModelPricingCacheEntries,
  upsertModelPricingCacheEntry: mocks.upsertModelPricingCacheEntry,
  deleteModelPricingCacheEntry: mocks.deleteModelPricingCacheEntry,
}));

vi.mock("@/lib/pricing/jev-resolver", () => ({
  resolveAndCacheModels: mocks.resolveAndCacheModels,
  testPricingAiConnection: mocks.testPricingAiConnection,
}));

vi.mock("@/lib/leaderboard/aggregates", () => ({
  invalidateLeaderboardSnapshots: mocks.invalidateLeaderboardSnapshots,
}));

vi.mock("@/lib/system-settings", () => ({
  getRuntimeSettings: mocks.getRuntimeSettings,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import { DELETE, GET, PUT } from "./route";
import { POST as POST_SYNC } from "./sync/route";
import { POST as POST_TEST } from "./test/route";

describe("admin pricing routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireAdminApiSession.mockResolvedValue({
      ok: true,
      session: { user: { id: "admin-1" } },
    });
    mocks.listModelPricingCacheEntries.mockResolvedValue({
      entries: [],
      summary: {
        total: 0,
        matched: 0,
        unmatched: 0,
        manual: 0,
        jev: 0,
        catalog: 0,
      },
    });
    mocks.upsertModelPricingCacheEntry.mockResolvedValue({
      rawModel: "xopglm52",
      status: "matched",
      source: "manual",
    });
    mocks.deleteModelPricingCacheEntry.mockResolvedValue(true);
    mocks.invalidateLeaderboardSnapshots.mockResolvedValue(undefined);
    mocks.prisma.usageBucket.findMany.mockResolvedValue([
      { model: "xopglm52" },
    ]);
    mocks.prisma.usageSession.findMany.mockResolvedValue([
      { primaryModel: "gemini-4-hydrogen-tiered-high" },
    ]);
    mocks.resolveAndCacheModels.mockResolvedValue({
      scanned: 2,
      matchedByCatalog: 1,
      matchedByJev: 1,
      unmatched: 0,
      skippedCached: 0,
      skippedAiDisabled: 0,
      errors: 0,
    });
    mocks.getRuntimeSettings.mockResolvedValue({
      pricingAi: {
        enabled: true,
        apiBaseUrl: "https://api.example.com",
        apiKey: "sk-test-only",
        models: ["drex-max-v1.2", "subq-snap-1.3", "jev-1.14.0"],
        minConfidence: 0.8,
        minVotes: 2,
      },
    });
    mocks.testPricingAiConnection.mockResolvedValue([
      {
        model: "drex-max-v1.2",
        ok: true,
        status: 200,
        latencyMs: 120,
      },
    ]);
  });

  it("blocks unauthenticated requests on GET /api/admin/pricing", async () => {
    mocks.requireAdminApiSession.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 }),
    });

    const response = await GET(
      new Request("https://arena.example/api/admin/pricing"),
    );
    expect(response.status).toBe(401);
  });

  it("lists, manually upserts, and deletes local price table entries", async () => {
    const getRes = await GET(
      new Request(
        "https://arena.example/api/admin/pricing?status=matched&q=glm",
      ),
    );
    expect(getRes.status).toBe(200);
    expect(mocks.listModelPricingCacheEntries).toHaveBeenCalledWith({
      status: "matched",
      query: "glm",
    });

    const putRes = await PUT(
      new Request("https://arena.example/api/admin/pricing", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rawModel: "xopglm52",
          status: "matched",
          providerId: "zai",
          matchedModelId: "glm-5.2",
          inputCost: 1.4,
          outputCost: 4.4,
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    expect(mocks.upsertModelPricingCacheEntry).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateLeaderboardSnapshots).toHaveBeenCalledTimes(1);

    const delRes = await DELETE(
      new Request("https://arena.example/api/admin/pricing?rawModel=xopglm52", {
        method: "DELETE",
      }),
    );
    expect(delRes.status).toBe(200);
    expect(mocks.deleteModelPricingCacheEntry).toHaveBeenCalledWith("xopglm52");
  });

  it("scans DB models via POST /api/admin/pricing/sync and tests connection via POST /api/admin/pricing/test", async () => {
    const syncRes = await POST_SYNC(
      new Request("https://arena.example/api/admin/pricing/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ forceUnmatched: true }),
      }),
    );
    expect(syncRes.status).toBe(200);
    expect(mocks.resolveAndCacheModels).toHaveBeenCalledWith(
      ["xopglm52", "gemini-4-hydrogen-tiered-high"],
      { forceUnmatched: true },
    );

    const testRes = await POST_TEST(
      new Request("https://arena.example/api/admin/pricing/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }),
    );
    expect(testRes.status).toBe(200);
    expect(mocks.testPricingAiConnection).toHaveBeenCalledWith({
      apiBaseUrl: "https://api.example.com",
      apiKey: "sk-test-only",
      models: ["drex-max-v1.2", "subq-snap-1.3", "jev-1.14.0"],
    });
  });
});
