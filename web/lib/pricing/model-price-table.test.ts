import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  prisma: {
    modelPricingCache: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: mocks.prisma }));

import type { PricingCatalog } from "./catalog";
import {
  attachLocalPriceTableToCatalog,
  deleteModelPricingCacheEntry,
  getLocalPriceTableEntry,
  invalidateModelPriceTableCache,
  listModelPricingCacheEntries,
  loadActiveLocalPriceTableEntries,
  upsertModelPricingCacheEntry,
} from "./model-price-table";
import {
  LOCAL_PRICE_TABLE_PROVIDER_ID,
  MANUAL_PRICE_TABLE_PROVIDER_ID,
} from "./providers";

describe("model-price-table", () => {
  const now = new Date("2026-12-08T00:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    invalidateModelPriceTableCache();
  });

  it("caches active DB rows in memory and invalidates on upsert/delete", async () => {
    mocks.prisma.modelPricingCache.findMany.mockResolvedValue([
      {
        rawModel: "xopglm52",
        status: "matched",
        source: "jev",
        providerId: "zai",
        providerName: "Z.AI",
        matchedModelId: "glm-5.2",
        matchedModelName: "GLM-5.2",
        inputCost: 1.4,
        outputCost: 4.4,
        reasoningCost: null,
        cacheReadCost: 0.26,
        cacheWriteCost: null,
        confidence: 0.99,
        resolvedAt: now,
        expiresAt: null,
        updatedAt: now,
      },
    ]);

    const first = await loadActiveLocalPriceTableEntries();
    const second = await loadActiveLocalPriceTableEntries();
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(mocks.prisma.modelPricingCache.findMany).toHaveBeenCalledTimes(1);

    mocks.prisma.modelPricingCache.upsert.mockResolvedValue({
      rawModel: "xopglm52",
      status: "matched",
      source: "manual",
      providerId: "zai",
      providerName: "Z.AI",
      matchedModelId: "glm-5.2",
      matchedModelName: "GLM-5.2",
      inputCost: 1.5,
      outputCost: 4.5,
      reasoningCost: null,
      cacheReadCost: null,
      cacheWriteCost: null,
      confidence: 1,
      resolvedAt: now,
      expiresAt: null,
      updatedAt: now,
    });

    await upsertModelPricingCacheEntry({
      rawModel: " XopGLM52 ",
      status: "matched",
      source: "manual",
      providerId: "zai",
      matchedModelId: "glm-5.2",
      cost: { input: 1.5, output: 4.5 },
    });

    await loadActiveLocalPriceTableEntries();
    expect(mocks.prisma.modelPricingCache.findMany).toHaveBeenCalledTimes(2);

    mocks.prisma.modelPricingCache.deleteMany.mockResolvedValue({ count: 1 });
    await expect(deleteModelPricingCacheEntry("xopglm52")).resolves.toBe(true);
  });

  it("refreshes live upstream cost for non-manual rows and falls back to snapshot when upstream is absent", () => {
    const baseCatalog: PricingCatalog = new Map([
      [
        "zai",
        {
          id: "zai",
          name: "Z.AI",
          modelsByLower: new Map([
            [
              "glm-5.2",
              {
                id: "glm-5.2",
                name: "GLM-5.2 Live",
                cost: { input: 1.2, output: 4.0 },
              },
            ],
          ]),
        },
      ],
    ]);

    const augmented = attachLocalPriceTableToCatalog(baseCatalog, [
      {
        rawModel: "xopglm52",
        status: "matched",
        source: "jev",
        providerId: "zai",
        providerName: "Z.AI",
        matchedModelId: "glm-5.2",
        matchedModelName: "GLM-5.2",
        cost: { input: 1.4, output: 4.4 },
        confidence: 0.99,
        resolvedAt: now,
        expiresAt: null,
        updatedAt: now,
      },
      {
        rawModel: "retired-model",
        status: "matched",
        source: "catalog",
        providerId: "xiaomi",
        providerName: "Xiaomi",
        matchedModelId: "mimo-v2.5-pro",
        matchedModelName: "MiMo V2.5 Pro",
        cost: { input: 0.435, output: 0.87 },
        confidence: 1,
        resolvedAt: now,
        expiresAt: null,
        updatedAt: now,
      },
      {
        rawModel: "custom-override",
        status: "matched",
        source: "manual",
        providerId: "zai",
        providerName: "Z.AI",
        matchedModelId: "glm-5.2",
        matchedModelName: "GLM-5.2 Manual",
        cost: { input: 9.9, output: 19.9 },
        confidence: 1,
        resolvedAt: now,
        expiresAt: null,
        updatedAt: now,
      },
      {
        rawModel: "安魂",
        status: "unmatched",
        source: "jev",
        providerId: null,
        providerName: null,
        matchedModelId: null,
        matchedModelName: null,
        cost: null,
        confidence: 1,
        resolvedAt: now,
        expiresAt: null,
        updatedAt: now,
      },
    ]);

    // Live cost refreshed from baseCatalog for JEV entry.
    expect(
      augmented
        ?.get(LOCAL_PRICE_TABLE_PROVIDER_ID)
        ?.modelsByLower.get("xopglm52")?.cost,
    ).toEqual({ input: 1.2, output: 4.0 });

    // Snapshot preserved for retired upstream model.
    expect(
      augmented
        ?.get(LOCAL_PRICE_TABLE_PROVIDER_ID)
        ?.modelsByLower.get("retired-model")?.cost,
    ).toEqual({ input: 0.435, output: 0.87 });

    // Manual override keeps exact manual cost without being overwritten by live catalog.
    expect(
      augmented
        ?.get(MANUAL_PRICE_TABLE_PROVIDER_ID)
        ?.modelsByLower.get("custom-override")?.cost,
    ).toEqual({ input: 9.9, output: 19.9 });

    // Even when upstream catalog is null (outage), persisted prices still hydrate.
    const outageCatalog = attachLocalPriceTableToCatalog(null, [
      {
        rawModel: "xopglm52",
        status: "matched",
        source: "jev",
        providerId: "zai",
        providerName: "Z.AI",
        matchedModelId: "glm-5.2",
        matchedModelName: "GLM-5.2",
        cost: { input: 1.4, output: 4.4 },
        confidence: 0.99,
        resolvedAt: now,
        expiresAt: null,
        updatedAt: now,
      },
    ]);
    expect(
      outageCatalog
        ?.get(LOCAL_PRICE_TABLE_PROVIDER_ID)
        ?.modelsByLower.get("xopglm52")?.cost,
    ).toEqual({ input: 1.4, output: 4.4 });
  });

  it("ignores expired rows in getLocalPriceTableEntry and summarizes listModelPricingCacheEntries", async () => {
    mocks.prisma.modelPricingCache.findUnique.mockResolvedValue({
      rawModel: "expired-model",
      status: "unmatched",
      source: "jev",
      providerId: null,
      providerName: null,
      matchedModelId: null,
      matchedModelName: null,
      inputCost: null,
      outputCost: null,
      reasoningCost: null,
      cacheReadCost: null,
      cacheWriteCost: null,
      confidence: 0.9,
      resolvedAt: now,
      expiresAt: new Date("2020-01-01T00:00:00.000Z"),
      updatedAt: now,
    });
    await expect(getLocalPriceTableEntry("expired-model")).resolves.toBeNull();

    mocks.prisma.modelPricingCache.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { status: "matched", source: "jev" },
        { status: "matched", source: "manual" },
        { status: "unmatched", source: "jev" },
      ]);
    const list = await listModelPricingCacheEntries({ status: "matched" });
    expect(list.summary).toEqual({
      total: 3,
      matched: 2,
      unmatched: 1,
      manual: 1,
      jev: 2,
      catalog: 0,
    });
  });
});
