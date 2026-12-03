import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({
  unstable_cache: <T>(fn: T) => fn,
}));

import {
  createPricingCatalogSnapshot,
  FALLBACK_PRICING_CATALOG_URL,
  fetchPricingCatalogSnapshot,
  getPricingCatalog,
  hydratePricingCatalogSnapshot,
  normalizeModelLookupKey,
  normalizePricingCost,
  PRIMARY_PRICING_CATALOG_URL,
  PRIMARY_PRICING_MANIFEST_URL,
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

describe("fetchPricingCatalogSnapshot", () => {
  afterEach(() => {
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

  it("fetches llm-metadata first, caps request time, and keeps stepfun-ai while dropping resellers", async () => {
    const fetchMock = stubFetch(() =>
      Response.json({
        anthropic: {
          id: "anthropic",
          models: { "claude-opus-4-6": { cost: { input: 5 } } },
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
      }),
    );

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "anthropic",
        null,
        [["claude-opus-4-6", "claude-opus-4-6", null, { input: 5 }]],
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
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(PRIMARY_PRICING_CATALOG_URL);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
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
      throw new Error(`Unexpected URL: ${url}`);
    });

    await expect(fetchPricingCatalogSnapshot()).resolves.toEqual([
      [
        "minimax-cn",
        null,
        [["minimax-m2", "MiniMax-M2", null, { input: 1, output: 2 }]],
      ],
    ]);
    expect(manifestSuccessFetch).toHaveBeenCalledTimes(2);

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
      return new Response("manifest unavailable", { status: 503 });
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
});
