import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
}));

import {
  createPricingCatalogSnapshot,
  extractFallbackPricingProvider,
  FALLBACK_PRICING_CATALOG_URL,
  fetchPricingCatalogSnapshot,
  getPricingCatalog,
  hydratePricingCatalogSnapshot,
  mergePricingCatalogSnapshots,
  normalizeModelLookupKey,
  normalizePricingCost,
  PRICING_CATALOG_FAILURE_COOLDOWN_MS,
  PRICING_CATALOG_REVALIDATE_SECONDS,
  PRIMARY_PRICING_CATALOG_URL,
  PRIMARY_PRICING_MANIFEST_URL,
  resetPricingCatalogFailureCooldown,
  stripDateSnapshotSuffix,
} from "./catalog";

describe("pricing catalog snapshot", () => {
  it("compacts the upstream payload and hydrates the lookup maps back", () => {
    const rawPayload = {
      openai: {
        id: "openai",
        name: "OpenAI",
        models: {
          "gpt-4.1": {
            name: "GPT-4.1",
            cost: {
              input: 2,
              output: 8,
            },
          },
          "gpt-4.1-mini": {
            id: "gpt-4.1-mini",
          },
        },
      },
      minimax: {
        id: "minimax",
        models: {
          "minimax-m2.5": {
            id: "MiniMax-M2.5",
            name: "MiniMax M2.5",
            cost: {
              input: 0.3,
            },
          },
        },
      },
    };

    const snapshot = createPricingCatalogSnapshot(rawPayload);

    expect(snapshot).toEqual([
      [
        "openai",
        "OpenAI",
        [
          [
            "gpt-4.1",
            "gpt-4.1",
            "GPT-4.1",
            {
              input: 2,
              output: 8,
            },
          ],
          ["gpt-4.1-mini", "gpt-4.1-mini", null, null],
        ],
      ],
      [
        "minimax",
        null,
        [
          [
            "minimax-m2.5",
            "MiniMax-M2.5",
            "MiniMax M2.5",
            {
              input: 0.3,
            },
          ],
        ],
      ],
    ]);

    expect(JSON.stringify(snapshot).length).toBeLessThan(
      JSON.stringify(rawPayload).length,
    );

    const catalog = hydratePricingCatalogSnapshot(snapshot);

    expect(catalog.get("openai")).toEqual({
      id: "openai",
      name: "OpenAI",
      modelsByLower: new Map([
        [
          "gpt-4.1",
          {
            id: "gpt-4.1",
            name: "GPT-4.1",
            cost: {
              input: 2,
              output: 8,
            },
          },
        ],
        [
          "gpt-4.1-mini",
          {
            id: "gpt-4.1-mini",
            name: "gpt-4.1-mini",
            cost: null,
          },
        ],
      ]),
    });

    expect(catalog.get("minimax")).toEqual({
      id: "minimax",
      name: "minimax",
      modelsByLower: new Map([
        [
          "minimax-m2.5",
          {
            id: "MiniMax-M2.5",
            name: "MiniMax M2.5",
            cost: {
              input: 0.3,
            },
          },
        ],
      ]),
    });
  });

  it("lowercases and trims model names via normalizeModelLookupKey", () => {
    expect(normalizeModelLookupKey("GPT-4.1")).toBe("gpt-4.1");
  });

  it("trims whitespace from model names via normalizeModelLookupKey", () => {
    expect(normalizeModelLookupKey("  gpt-4.1  ")).toBe("gpt-4.1");
  });

  it("returns empty string for empty input to normalizeModelLookupKey", () => {
    expect(normalizeModelLookupKey("")).toBe("");
  });

  it("preserves special characters in normalizeModelLookupKey", () => {
    expect(normalizeModelLookupKey("Model-@#$!")).toBe("model-@#$!");
  });

  it("creates an empty snapshot and hydrates to an empty catalog from an empty payload", () => {
    const snapshot = createPricingCatalogSnapshot({});
    expect(snapshot).toEqual([]);

    const catalog = hydratePricingCatalogSnapshot(snapshot);
    expect(catalog.size).toBe(0);
  });

  it("falls back to the key name when a provider has no id field", () => {
    const rawPayload = {
      myProvider: {
        name: "My Provider",
        models: {
          "my-model": {
            id: "my-model",
          },
        },
      },
    };

    const snapshot = createPricingCatalogSnapshot(rawPayload);
    expect(snapshot).toEqual([
      ["myProvider", "My Provider", [["my-model", "my-model", null, null]]],
    ]);

    const catalog = hydratePricingCatalogSnapshot(snapshot);
    expect(catalog.get("myProvider")?.id).toBe("myProvider");
    expect(catalog.get("myProvider")?.name).toBe("My Provider");
  });

  it("hydrates an empty array snapshot to an empty catalog", () => {
    const catalog = hydratePricingCatalogSnapshot([]);
    expect(catalog.size).toBe(0);
  });

  it("handles multiple providers in a single payload", () => {
    const rawPayload = {
      openai: {
        id: "openai",
        models: {
          "gpt-4.1": { id: "gpt-4.1" },
        },
      },
      google: {
        id: "google",
        models: {
          "gemini-pro": { id: "gemini-pro" },
        },
      },
    };

    const snapshot = createPricingCatalogSnapshot(rawPayload);
    expect(snapshot).toHaveLength(2);

    const catalog = hydratePricingCatalogSnapshot(snapshot);
    expect(catalog.get("openai")).toBeDefined();
    expect(catalog.get("google")).toBeDefined();
    expect(catalog.get("openai")?.modelsByLower.has("gpt-4.1")).toBe(true);
    expect(catalog.get("google")?.modelsByLower.has("gemini-pro")).toBe(true);
  });
  it("skips subscription providers and strips non-token cost fields", () => {
    const snapshot = createPricingCatalogSnapshot({
      "stepfun-ai": {
        id: "stepfun-ai",
        name: "StepFun (Global)",
        models: {
          "step-5": {
            id: "step-5",
            cost: {
              input: 1,
              output: 2.7,
              cache_read: 0.1,
              tiers: [{ tier: { size: 128000, type: "context" }, input: 2 }],
              schedule: { timezone: "UTC" },
            },
          },
          "step-video": {
            id: "step-video",
            cost: {
              per_second_2k: 0.8,
            },
          },
        },
      },
      "stepfun-ai-step-plan": {
        id: "stepfun-ai-step-plan",
        subscription: true,
        models: {
          "step-5": {
            id: "step-5",
            cost: { input: 0, output: 0 },
          },
        },
      },
    });

    expect(snapshot).toEqual([
      [
        "stepfun-ai",
        "StepFun (Global)",
        [
          [
            "step-5",
            "step-5",
            null,
            { input: 1, output: 2.7, cache_read: 0.1 },
          ],
          ["step-video", "step-video", null, null],
        ],
      ],
    ]);
  });

  it("normalizes non-USD costs with provided exchange rates and drops unknown currencies", () => {
    expect(
      normalizePricingCost(
        {
          currency: "CNY",
          input: 2.1,
          output: 8.4,
          cache_read: 0.21,
          cache_write: 2.625,
        },
        { CNY: 7 },
      ),
    ).toEqual({
      input: 0.3,
      output: 1.2,
      cache_read: 0.03,
      cache_write: 0.375,
    });

    expect(
      normalizePricingCost(
        {
          currency: "JPY",
          input: 100,
          output: 200,
        },
        { CNY: 7.3 },
      ),
    ).toBeNull();
  });

  it("indexes canonical_model_id and date-stripped aliases without overwriting exact catalog ids", () => {
    const snapshot = createPricingCatalogSnapshot({
      deepseek: {
        id: "deepseek",
        name: "DeepSeek",
        models: {
          "deepseek-v4-flash": {
            id: "deepseek-v4-flash",
            name: "DeepSeek V4 Flash",
            status: "deprecated",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
            cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
          },
          "deepseek-flash": {
            id: "deepseek-flash",
            name: "DeepSeek V4.1 Flash 1017",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
            cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
          },
          "deepseek-v4-pro": {
            id: "deepseek-v4-pro",
            name: "DeepSeek V4 Pro",
            canonical_model_id: "deepseek/deepseek-v4-pro-0813",
            cost: { input: 0.66, output: 1.98, cache_read: 0.022 },
          },
        },
      },
      zai: {
        id: "zai",
        name: "Z.AI",
        models: {
          "glm-5.3-flash": {
            id: "glm-5.3-flash",
            name: "GLM 5.3 Flash",
            cost: { input: 0.1, output: 0.4 },
          },
          "glm-5.3-flashx": {
            id: "glm-5.3-flashx",
            name: "GLM 5.3 FlashX",
            canonical_model_id: "zhipuai/glm-5.3-flash",
            cost: { input: 0.5, output: 2 },
          },
        },
      },
      volcengine: {
        id: "volcengine",
        name: "Volcengine Ark",
        models: {
          "doubao-seed-2-1-pro-260628": {
            id: "doubao-seed-2-1-pro-260628",
            cost: { input: 0.2, output: 0.8 },
          },
          "doubao-seed-2-1-pro-260915": {
            id: "doubao-seed-2-1-pro-260915",
            cost: { input: 0.3, output: 1.2 },
          },
        },
      },
    });

    const catalog = hydratePricingCatalogSnapshot(snapshot);
    const deepseek = catalog.get("deepseek")?.modelsByLower;

    // Active entry wins over deprecated entry for shared canonical_model_id.
    expect(deepseek?.get("deepseek-v4.1-flash-1017")).toEqual({
      id: "deepseek-flash",
      name: "DeepSeek V4.1 Flash 1017",
      cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
    });
    expect(deepseek?.get("deepseek-v4.1-flash")).toEqual({
      id: "deepseek-flash",
      name: "DeepSeek V4.1 Flash 1017",
      cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
    });
    expect(deepseek?.get("deepseek-v4-pro-0813")?.id).toBe("deepseek-v4-pro");

    // Exact modelId must never be overwritten by another model's canonical alias.
    expect(catalog.get("zai")?.modelsByLower.get("glm-5.3-flash")).toEqual({
      id: "glm-5.3-flash",
      name: "GLM 5.3 Flash",
      cost: { input: 0.1, output: 0.4 },
    });

    // When multiple dated snapshots share a base name, the newest snapshot wins.
    expect(
      catalog.get("volcengine")?.modelsByLower.get("doubao-seed-2-1-pro")?.id,
    ).toBe("doubao-seed-2-1-pro-260915");
  });

  it("strips only valid date-snapshot suffixes", () => {
    expect(stripDateSnapshotSuffix("deepseek-v4.1-flash-1017")).toBe(
      "deepseek-v4.1-flash",
    );
    expect(stripDateSnapshotSuffix("deepseek-v4-pro-0813")).toBe(
      "deepseek-v4-pro",
    );
    expect(stripDateSnapshotSuffix("claude-opus-4-6-20260514")).toBe(
      "claude-opus-4-6",
    );
    expect(stripDateSnapshotSuffix("gpt-4o-2024-11-20")).toBe("gpt-4o");
    expect(stripDateSnapshotSuffix("step-3.5-flash-2603")).toBe(
      "step-3.5-flash",
    );
    expect(stripDateSnapshotSuffix("doubao-seed-2-1-pro-260915")).toBe(
      "doubao-seed-2-1-pro",
    );
    expect(stripDateSnapshotSuffix("deep-research-preview-04-2026")).toBe(
      "deep-research-preview",
    );
    expect(stripDateSnapshotSuffix("deepseek-v4.1-flash-expires-on-0910")).toBe(
      "deepseek-v4.1-flash",
    );
    expect(
      stripDateSnapshotSuffix("deepseek-v4.1-flash-expires-on-2026-09-10"),
    ).toBe("deepseek-v4.1-flash");
    expect(stripDateSnapshotSuffix("deepseek-v4-flash-202605")).toBe(
      "deepseek-v4-flash",
    );

    expect(stripDateSnapshotSuffix("glm-4-32b-128k")).toBeNull();
    expect(stripDateSnapshotSuffix("gpt-4.1-2025")).toBeNull();
    expect(stripDateSnapshotSuffix("deepseek-1017")).toBeNull();
  });

  it("deduplicates normalized lookup keys preferring priced models and sorts MM-YYYY chronologically", () => {
    const snapshot = createPricingCatalogSnapshot({
      minimax: {
        id: "minimax",
        models: {
          "MiniMax-M2.5": {
            id: "MiniMax-M2.5",
            cost: { input: 0.3, output: 1.2 },
          },
          "minimax-m2.5": {
            id: "minimax-m2.5",
            cost: null,
          },
        },
      },
      google: {
        id: "google",
        models: {
          "deep-research-preview-12-2025": {
            id: "deep-research-preview-12-2025",
            cost: { input: 1, output: 2 },
          },
          "deep-research-preview-04-2026": {
            id: "deep-research-preview-04-2026",
            cost: { input: 1.5, output: 3 },
          },
        },
      },
    });

    const minimaxModels = snapshot.find(([id]) => id === "minimax")?.[2] ?? [];
    expect(minimaxModels).toHaveLength(1);
    expect(minimaxModels[0]).toEqual([
      "minimax-m2.5",
      "MiniMax-M2.5",
      null,
      { input: 0.3, output: 1.2 },
    ]);

    const catalog = hydratePricingCatalogSnapshot(snapshot);
    expect(
      catalog.get("minimax")?.modelsByLower.get("minimax-m2.5")?.cost,
    ).toEqual({ input: 0.3, output: 1.2 });
    expect(
      catalog.get("google")?.modelsByLower.get("deep-research-preview")?.id,
    ).toBe("deep-research-preview-04-2026");
  });
});

describe("pricing catalog provider filter", () => {
  it("keeps only the requested providers", () => {
    const snapshot = createPricingCatalogSnapshot(
      {
        anthropic: { models: { "claude-opus-4-6": {} } },
        openrouter: { models: { "anthropic/claude-opus-4.6": {} } },
      },
      new Set(["anthropic"]),
    );

    expect(snapshot.map(([providerId]) => providerId)).toEqual(["anthropic"]);
  });
});

describe("mergePricingCatalogSnapshots", () => {
  it("keeps primary priced entries untouched while backfilling missing providers, missing models, and unpriced primary entries from fallback", () => {
    const merged = mergePricingCatalogSnapshots(
      [
        [
          "minimax",
          "MiniMax (minimax.io)",
          [
            [
              "minimax-m3",
              "MiniMax-M3",
              null,
              { input: 0.3, output: 1.2, cache_read: 0.06 },
            ],
            ["minimax-m3.5", "MiniMax-M3.5", null, null],
            ["minimax-unpriced", "MiniMax-Unpriced", null, null],
          ],
        ],
        [
          "anthropic",
          null,
          [["claude-opus-4-6", "claude-opus-4-6", null, { input: 5 }]],
        ],
      ],
      [
        [
          "minimax",
          "MiniMax",
          [
            // Must NOT overwrite primary's priced MiniMax-M3.
            [
              "minimax-m3",
              "MiniMax-M3",
              "Different Name",
              { input: 9.9, output: 9.9 },
            ],
            // Must backfill primary's unpriced MiniMax-M3.5.
            [
              "minimax-m3.5",
              "MiniMax-M3.5",
              "MiniMax M3.5",
              { input: 0.5, output: 2 },
            ],
            // Both unpriced -> keep primary's entry.
            ["minimax-unpriced", "MiniMax-Unpriced", "Fallback Name", null],
            // Newly released model only present in models.dev.
            [
              "minimax-m4",
              "MiniMax-M4",
              null,
              { input: 0.8, output: 3.1, cache_read: 0.05 },
            ],
          ],
        ],
        [
          "anthropic",
          "Anthropic",
          [["claude-opus-4-6", "claude-opus-4-6", null, { input: 99 }]],
        ],
        [
          "openai",
          "OpenAI",
          [["gpt-5.4", "gpt-5.4", null, { input: 2.5, output: 15 }]],
        ],
      ],
    );

    expect(merged).toEqual([
      [
        "minimax",
        "MiniMax (minimax.io)",
        [
          [
            "minimax-m3",
            "MiniMax-M3",
            null,
            { input: 0.3, output: 1.2, cache_read: 0.06 },
          ],
          [
            "minimax-m3.5",
            "MiniMax-M3.5",
            "MiniMax M3.5",
            { input: 0.5, output: 2 },
          ],
          ["minimax-unpriced", "MiniMax-Unpriced", null, null],
          [
            "minimax-m4",
            "MiniMax-M4",
            null,
            { input: 0.8, output: 3.1, cache_read: 0.05 },
          ],
        ],
      ],
      [
        "anthropic",
        "Anthropic",
        [["claude-opus-4-6", "claude-opus-4-6", null, { input: 5 }]],
      ],
      [
        "openai",
        "OpenAI",
        [["gpt-5.4", "gpt-5.4", null, { input: 2.5, output: 15 }]],
      ],
    ]);
  });
});

describe("fetchPricingCatalogSnapshot", () => {
  afterEach(() => {
    resetPricingCatalogFailureCooldown();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubFetch(factory: (url: string) => Promise<Response> | Response) {
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      return Promise.resolve(factory(url));
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("uses a 1-hour cache revalidate window", () => {
    expect(PRICING_CATALOG_REVALIDATE_SECONDS).toBe(3600);
  });

  it("merges llm-metadata (primary) with models.dev (backfill), caps request time, and drops resellers", async () => {
    const fetchMock = stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return Response.json({
          anthropic: {
            id: "anthropic",
            models: { "claude-opus-4-6": { cost: { input: 5 } } },
          },
          minimax: {
            id: "minimax",
            name: "MiniMax (minimax.io)",
            models: {
              "MiniMax-M3": {
                id: "MiniMax-M3",
                cost: { input: 0.3, output: 1.2, cache_read: 0.06 },
              },
            },
          },
          "stepfun-ai": {
            id: "stepfun-ai",
            name: "StepFun (Global)",
            models: {
              "step-5": {
                cost: { input: 1, output: 2.7, cache_read: 0.1 },
              },
            },
          },
          openrouter: {
            id: "openrouter",
            models: { "anthropic/claude-opus-4.6": { cost: { input: 9 } } },
          },
        });
      }
      if (url === FALLBACK_PRICING_CATALOG_URL) {
        return Response.json({
          anthropic: {
            id: "anthropic",
            models: { "claude-opus-4-6": { cost: { input: 99 } } },
          },
          minimax: {
            id: "minimax",
            name: "MiniMax",
            models: {
              "MiniMax-M3": {
                id: "MiniMax-M3",
                cost: { input: 9, output: 9 },
              },
              "MiniMax-M4": {
                id: "MiniMax-M4",
                cost: { input: 0.8, output: 3.1, cache_read: 0.05 },
              },
            },
          },
          openrouter: {
            id: "openrouter",
            models: { "minimax/minimax-m4": { cost: { input: 1 } } },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "anthropic",
        null,
        [["claude-opus-4-6", "claude-opus-4-6", null, { input: 5 }]],
      ],
      [
        "minimax",
        "MiniMax (minimax.io)",
        [
          [
            "minimax-m3",
            "MiniMax-M3",
            null,
            { input: 0.3, output: 1.2, cache_read: 0.06 },
          ],
          [
            "minimax-m4",
            "MiniMax-M4",
            null,
            { input: 0.8, output: 3.1, cache_read: 0.05 },
          ],
        ],
      ],
      [
        "stepfun-ai",
        "StepFun (Global)",
        [
          [
            "step-5",
            "step-5",
            null,
            { input: 1, output: 2.7, cache_read: 0.1 },
          ],
        ],
      ],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual([
      PRIMARY_PRICING_CATALOG_URL,
      FALLBACK_PRICING_CATALOG_URL,
    ]);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock.mock.calls[1]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns primary snapshot cleanly when models.dev fails", async () => {
    stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return Response.json({
          anthropic: {
            id: "anthropic",
            models: { "claude-opus-4-6": { cost: { input: 5 } } },
          },
        });
      }
      return new Response("models.dev unavailable", { status: 503 });
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "anthropic",
        null,
        [["claude-opus-4-6", "claude-opus-4-6", null, { input: 5 }]],
      ],
    ]);
  });

  it("normalizes CNY fallback prices using manifest exchangeRates and falls back to default rate on manifest error", async () => {
    const manifestSuccessFetch = stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return Response.json({
          "minimax-cn": {
            id: "minimax-cn",
            models: {
              "MiniMax-M2": {
                id: "MiniMax-M2",
                cost: { currency: "CNY", input: 7, output: 14 },
              },
            },
          },
        });
      }
      if (url === PRIMARY_PRICING_MANIFEST_URL) {
        return Response.json({
          newapi: { exchangeRates: { CNY: 7 } },
        });
      }
      if (url === FALLBACK_PRICING_CATALOG_URL) {
        return new Response("models.dev unavailable", { status: 503 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "minimax-cn",
        null,
        [["minimax-m2", "MiniMax-M2", null, { input: 1, output: 2 }]],
      ],
    ]);
    expect(manifestSuccessFetch).toHaveBeenCalledTimes(3);

    stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return Response.json({
          "minimax-cn": {
            id: "minimax-cn",
            models: {
              "MiniMax-M2": {
                id: "MiniMax-M2",
                cost: { currency: "CNY", input: 7.3, output: 14.6 },
              },
            },
          },
        });
      }
      return new Response("unavailable", { status: 503 });
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "minimax-cn",
        null,
        [["minimax-m2", "MiniMax-M2", null, { input: 1, output: 2 }]],
      ],
    ]);
  });

  it("falls back to models.dev when llm-metadata fails, errors, or returns no priced providers", async () => {
    const fetchOn503 = stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return new Response("unavailable", { status: 503 });
      }
      if (url === FALLBACK_PRICING_CATALOG_URL) {
        return Response.json({
          "stepfun-ai": {
            id: "stepfun-ai",
            name: "StepFun (Global)",
            models: {
              "step-5": { cost: { input: 1, output: 2.7, cache_read: 0.1 } },
            },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "stepfun-ai",
        "StepFun (Global)",
        [
          [
            "step-5",
            "step-5",
            null,
            { input: 1, output: 2.7, cache_read: 0.1 },
          ],
        ],
      ],
    ]);
    expect(fetchOn503.mock.calls.map((call) => call[0])).toEqual([
      PRIMARY_PRICING_CATALOG_URL,
      FALLBACK_PRICING_CATALOG_URL,
    ]);

    stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return Response.json({ openrouter: { models: {} } });
      }
      return Response.json({
        openai: {
          id: "openai",
          models: { "gpt-5.4": { cost: { input: 2.5, output: 15 } } },
        },
      });
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "openai",
        null,
        [["gpt-5.4", "gpt-5.4", null, { input: 2.5, output: 15 }]],
      ],
    ]);
  });

  // `unstable_cache` would store a resolved value for the whole revalidate
  // window, so every failure has to surface as a rejection.
  it("rejects when both primary and fallback return error status", async () => {
    stubFetch(() => new Response("unavailable", { status: 503 }));

    await expect(fetchPricingCatalogSnapshot()).rejects.toThrow("503");
  });

  it("rejects when both primary and fallback have no priced provider", async () => {
    stubFetch(() => Response.json({ openrouter: { models: {} } }));

    await expect(fetchPricingCatalogSnapshot()).rejects.toThrow(
      "none of the priced providers",
    );
  });

  it("lets getPricingCatalog fall back to null when both fetches fail", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await expect(getPricingCatalog()).resolves.toBeNull();
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to load the pricing catalog",
      expect.objectContaining({ error: expect.any(Error) }),
    );
  });

  it("short-circuits getPricingCatalog during the 60s failure cooldown and recovers afterward", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T00:00:00.000Z"));

    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(getPricingCatalog()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Within cooldown: zero upstream fetches.
    vi.advanceTimersByTime(PRICING_CATALOG_FAILURE_COOLDOWN_MS - 1_000);
    await expect(getPricingCatalog()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // After cooldown expires: retries upstream and recovers.
    vi.advanceTimersByTime(1_001);
    const recoveryFetch = stubFetch((url) => {
      if (url === PRIMARY_PRICING_CATALOG_URL) {
        return Response.json({
          openai: {
            id: "openai",
            models: { "gpt-5.4": { cost: { input: 2.5, output: 15 } } },
          },
        });
      }
      return new Response("unavailable", { status: 503 });
    });

    const recovered = await getPricingCatalog();
    expect(recoveryFetch).toHaveBeenCalledTimes(2);
    expect(
      recovered?.get("openai")?.modelsByLower.get("gpt-5.4")?.cost,
    ).toEqual({ input: 2.5, output: 15 });
  });

  it("extracts curated fallback models absent from their official provider while skipping official and $0 entries", () => {
    const officialSnapshot = createPricingCatalogSnapshot(
      {
        anthropic: {
          id: "anthropic",
          models: {
            "claude-opus-4-6": { cost: { input: 5, output: 25 } },
          },
        },
        xiaomi: {
          id: "xiaomi",
          models: {
            "mimo-v2.6-pro": { cost: { input: 0.435, output: 0.87 } },
          },
        },
        zai: {
          id: "zai",
          models: {
            "glm-5.3": { cost: { input: 1.4, output: 4.4 } },
          },
        },
      },
      new Set(["anthropic", "xiaomi", "zai"]),
    );

    const fallbackProvider = extractFallbackPricingProvider(
      [
        {
          openrouter: {
            id: "openrouter",
            models: {
              "anthropic/claude-opus-4.6": { cost: { input: 9, output: 45 } },
              "z-ai/glm-5.3-prime": { cost: { input: 1.68, output: 5.28 } },
              "free/zero-model": { cost: { input: 0, output: 0 } },
            },
          },
          "opencode-go": {
            id: "opencode-go",
            models: {
              "mimo-v2.5-pro": {
                id: "mimo-v2.5-pro",
                name: "MiMo V2.5 Pro",
                cost: { input: 0.435, output: 0.87 },
              },
            },
          },
          "nano-gpt": {
            id: "nano-gpt",
            models: {
              "nex-agi/nex-n2.6": {
                id: "nex-agi/nex-n2.6",
                name: "Nex N2.6",
                cost: { input: 0.15, output: 0.5 },
              },
            },
          },
        },
      ],
      officialSnapshot,
    );

    expect(fallbackProvider?.[0]).toBe("__fallback__");
    const keys = (fallbackProvider?.[2] ?? []).map(([k]) => k);
    expect(keys).toEqual(["glm-5.3-prime", "mimo-v2.5-pro", "nex-n2.6"]);
  });

  it("extracts retired Claude models from helicone and mirrors dotted Claude ids under dashed keys", () => {
    const officialSnapshot = createPricingCatalogSnapshot(
      {
        anthropic: {
          id: "anthropic",
          models: {
            "claude-sonnet-4-6": { cost: { input: 3, output: 15 } },
          },
        },
      },
      new Set(["anthropic"]),
    );

    const fallbackProvider = extractFallbackPricingProvider(
      [
        {
          helicone: {
            id: "helicone",
            models: {
              "claude-3.7-sonnet": {
                id: "claude-3.7-sonnet",
                name: "Anthropic: Claude 3.7 Sonnet",
                cost: {
                  input: 3,
                  output: 15,
                  cache_read: 0.3,
                  cache_write: 3.75,
                },
              },
              "claude-sonnet-4.6": {
                id: "claude-sonnet-4.6",
                cost: { input: 9, output: 45 },
              },
            },
          },
        },
      ],
      officialSnapshot,
    );

    expect(fallbackProvider?.[0]).toBe("__fallback__");
    const keys = (fallbackProvider?.[2] ?? []).map(([k]) => k);
    expect(keys).toEqual(["claude-3.7-sonnet", "claude-3-7-sonnet"]);
  });

  it("excludes dated reseller duplicates from __fallback__ when the official provider already prices the base model", () => {
    const officialSnapshot = createPricingCatalogSnapshot(
      {
        deepseek: {
          id: "deepseek",
          models: {
            "deepseek-v4-flash": { cost: { input: 0.15, output: 0.6 } },
          },
        },
      },
      new Set(["deepseek"]),
    );

    const fallbackProvider = extractFallbackPricingProvider(
      [
        {
          openrouter: {
            id: "openrouter",
            models: {
              "deepseek/deepseek-v4-flash-0731": {
                cost: { input: 0.0458, output: 0.27 },
              },
              "nex-agi/nex-n2.6": {
                cost: { input: 0.15, output: 0.5 },
              },
            },
          },
        },
      ],
      officialSnapshot,
    );

    expect(fallbackProvider?.[0]).toBe("__fallback__");
    const keys = (fallbackProvider?.[2] ?? []).map(([k]) => k);
    expect(keys).toEqual(["nex-n2.6"]);
  });
});
