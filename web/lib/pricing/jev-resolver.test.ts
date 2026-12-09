import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getBasePricingCatalog: vi.fn(),
  getRuntimeSettings: vi.fn(),
  upsertModelPricingCacheEntry: vi.fn(),
  invalidateLeaderboardSnapshots: vi.fn(),
  prisma: {
    modelPricingCache: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("./catalog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./catalog")>();
  return {
    ...actual,
    getBasePricingCatalog: mocks.getBasePricingCatalog,
  };
});

vi.mock("./model-price-table", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-price-table")>();
  return {
    ...actual,
    upsertModelPricingCacheEntry: mocks.upsertModelPricingCacheEntry,
  };
});

vi.mock("@/lib/system-settings", () => ({
  getRuntimeSettings: mocks.getRuntimeSettings,
}));

vi.mock("@/lib/leaderboard/aggregates", () => ({
  invalidateLeaderboardSnapshots: mocks.invalidateLeaderboardSnapshots,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: mocks.prisma,
}));

import type { PricingCatalog } from "./catalog";
import {
  evaluateModelPricingWithJev,
  type PricingAiSingleModelResult,
  rankCatalogCandidatesForRawModel,
  resolveAndCacheModels,
  resolvePricingConsensus,
  testPricingAiConnection,
} from "./jev-resolver";

const sampleCatalog: PricingCatalog = new Map([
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
            name: "GLM-5.2",
            cost: { input: 1.4, output: 4.4, cache_read: 0.26 },
          },
        ],
        [
          "glm-5.3",
          {
            id: "glm-5.3",
            name: "GLM-5.3",
            cost: { input: 1.4, output: 4.4, cache_read: 0.26 },
          },
        ],
      ]),
    },
  ],
  [
    "google",
    {
      id: "google",
      name: "Google",
      modelsByLower: new Map([
        [
          "gemini-4-hydrogen",
          {
            id: "gemini-4-hydrogen",
            name: "Gemini 4 Hydrogen",
            cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
          },
        ],
      ]),
    },
  ],
  [
    "deepseek",
    {
      id: "deepseek",
      name: "DeepSeek",
      modelsByLower: new Map([
        [
          "deepseek-v4.1-flash-1017",
          {
            id: "deepseek-v4.1-flash-1017",
            name: "DeepSeek V4.1 Flash 1017",
            cost: { input: 0.15, output: 0.6, cache_read: 0.003 },
          },
        ],
      ]),
    },
  ],
]);

function makeVote(
  model: string,
  overrides: Partial<PricingAiSingleModelResult>,
): PricingAiSingleModelResult {
  return {
    model,
    ok: true,
    latencyMs: 100,
    choice: "NONE",
    probability: 0.99,
    shouldMapProb: 0.01,
    votedCandidateKey: null,
    ...overrides,
  };
}

describe("jev-resolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getBasePricingCatalog.mockResolvedValue(sampleCatalog);
    mocks.prisma.modelPricingCache.findMany.mockResolvedValue([]);
    mocks.upsertModelPricingCacheEntry.mockResolvedValue({});
    mocks.invalidateLeaderboardSnapshots.mockResolvedValue(undefined);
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
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ranks zai/glm-5.2 first for xopglm52 and skips non-Latin custom names", () => {
    const ranked = rankCatalogCandidatesForRawModel(sampleCatalog, "xopglm52");
    expect(ranked[0]?.key).toBe("zai/glm-5.2");

    expect(rankCatalogCandidatesForRawModel(sampleCatalog, "安魂")).toEqual([]);
    expect(rankCatalogCandidatesForRawModel(sampleCatalog, "unknown")).toEqual(
      [],
    );
  });

  it("deduplicates regional/fallback mirrors, skips foreign-brand resellers, and collapses same-provider aliases", () => {
    const noisyCatalog: PricingCatalog = new Map([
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
                name: "GLM-5.2",
                cost: { input: 1.4, output: 4.4 },
              },
            ],
          ]),
        },
      ],
      [
        "zhipuai",
        {
          id: "zhipuai",
          name: "Zhipu AI",
          modelsByLower: new Map([
            [
              "glm-5.2",
              {
                id: "glm-5.2",
                name: "GLM-5.2",
                cost: { input: 1.09, output: 3.83 },
              },
            ],
          ]),
        },
      ],
      [
        "moonshotai",
        {
          id: "moonshotai",
          name: "Moonshot AI",
          modelsByLower: new Map([
            [
              "kimi-k3.1-pro",
              {
                id: "kimi-k3.1-pro",
                name: "Kimi K3.1 Pro",
                cost: { input: 2, output: 10 },
              },
            ],
          ]),
        },
      ],
      [
        "moonshotai-cn",
        {
          id: "moonshotai-cn",
          name: "Moonshot AI (China)",
          modelsByLower: new Map([
            [
              "kimi-k3.1-pro",
              {
                id: "kimi-k3.1-pro",
                name: "Kimi K3.1 Pro",
                cost: { input: 1.94, output: 10.17 },
              },
            ],
          ]),
        },
      ],
      [
        "minimax",
        {
          id: "minimax",
          name: "MiniMax",
          modelsByLower: new Map([
            [
              "minimax-m3.1-flash",
              {
                id: "MiniMax-M3.1-Flash",
                name: "MiniMax M3.1 Flash",
                cost: { input: 0.15, output: 0.6 },
              },
            ],
          ]),
        },
      ],
      [
        "minimax-cn",
        {
          id: "minimax-cn",
          name: "MiniMax (China)",
          modelsByLower: new Map([
            [
              "minimax-m3.1-flash",
              {
                id: "MiniMax-M3.1-Flash",
                name: "MiniMax M3.1 Flash",
                cost: { input: 0.149, output: 0.597 },
              },
            ],
          ]),
        },
      ],
      [
        "deepseek",
        {
          id: "deepseek",
          name: "DeepSeek",
          modelsByLower: new Map([
            [
              "deepseek-flash",
              {
                id: "deepseek-flash",
                name: "DeepSeek V4.1 Flash 1017",
                cost: { input: 0.15, output: 0.6 },
              },
            ],
            [
              "deepseek-v4.1-flash-1017",
              {
                id: "deepseek-v4.1-flash-1017",
                name: "DeepSeek-V4.1-Flash-1017",
                cost: { input: 0.15, output: 0.6 },
              },
            ],
          ]),
        },
      ],
      [
        "alibaba-cn",
        {
          id: "alibaba-cn",
          name: "Alibaba (China)",
          modelsByLower: new Map([
            [
              "deepseek-v4.1-flash",
              {
                id: "deepseek-v4.1-flash",
                name: "DeepSeek V4.1 Flash",
                cost: { input: 0.3, output: 1.2 },
              },
            ],
            [
              "glm-5.2",
              {
                id: "glm-5.2",
                name: "GLM-5.2",
                cost: { input: 1.1, output: 3.85 },
              },
            ],
            [
              "kimi-k3.1-pro",
              {
                id: "kimi-k3.1-pro",
                name: "Kimi K3.1 Pro",
                cost: { input: 1.95, output: 10.18 },
              },
            ],
          ]),
        },
      ],
      [
        "__fallback__",
        {
          id: "__fallback__",
          name: "Reference Catalog",
          modelsByLower: new Map([
            [
              "kimi-k3-1-pro",
              {
                id: "kimi-k3-1-pro",
                name: "Kimi K3.1 Pro",
                cost: { input: 2, output: 10 },
              },
            ],
            [
              "glm-5.2:thinking",
              {
                id: "z-ai/glm-5.2:thinking",
                name: "GLM-5.2 Thinking",
                cost: { input: 0.53, output: 1.79 },
              },
            ],
          ]),
        },
      ],
    ]);

    const glmCandidates = rankCatalogCandidatesForRawModel(
      noisyCatalog,
      "glm-5.2-fp8",
    );
    expect(glmCandidates.map((c) => c.key)).toEqual(["zai/glm-5.2"]);

    const kimiCandidates = rankCatalogCandidatesForRawModel(
      noisyCatalog,
      "lingxi-kimi-k3.1-pro",
    );
    expect(kimiCandidates[0]?.key).toBe("moonshotai/kimi-k3.1-pro");
    expect(
      kimiCandidates.filter((c) => c.modelId.toLowerCase().includes("kimi")),
    ).toHaveLength(1);
    expect(kimiCandidates.map((c) => c.key)).not.toContain(
      "moonshotai-cn/kimi-k3.1-pro",
    );
    expect(kimiCandidates.map((c) => c.key)).not.toContain(
      "alibaba-cn/kimi-k3.1-pro",
    );
    expect(kimiCandidates.map((c) => c.key)).not.toContain(
      "__fallback__/kimi-k3-1-pro",
    );

    const minimaxCandidates = rankCatalogCandidatesForRawModel(
      noisyCatalog,
      "minimax-m3.1-flash-preview",
    );
    expect(minimaxCandidates[0]?.key).toBe("minimax/MiniMax-M3.1-Flash");
    expect(
      minimaxCandidates.filter((c) =>
        c.modelId.toLowerCase().includes("minimax"),
      ),
    ).toHaveLength(1);

    const deepseekCandidates = rankCatalogCandidatesForRawModel(
      noisyCatalog,
      "x-deepseek-v4.1-flash",
    );
    expect(deepseekCandidates[0]?.key).toBe(
      "deepseek/deepseek-v4.1-flash-1017",
    );
    expect(
      deepseekCandidates.filter((c) =>
        c.modelId.toLowerCase().includes("deepseek"),
      ),
    ).toHaveLength(1);
    expect(deepseekCandidates.map((c) => c.key)).not.toContain(
      "alibaba-cn/deepseek-v4.1-flash",
    );
    expect(deepseekCandidates.map((c) => c.key)).not.toContain(
      "deepseek/deepseek-flash",
    );
  });

  it("filters noisy __fallback__ derivatives, skips $0 entries, deduplicates fallback packaging clones, and recalls brand-matched fallback models", () => {
    const richCatalog: PricingCatalog = new Map([
      [
        "deepseek",
        {
          id: "deepseek",
          name: "DeepSeek",
          modelsByLower: new Map([
            [
              "deepseek-v4-flash",
              {
                id: "deepseek-v4-flash",
                name: "DeepSeek V4 Flash",
                cost: { input: 0.15, output: 0.6 },
              },
            ],
            [
              "deepseek-v4.1-flash-1017",
              {
                id: "deepseek-v4.1-flash-1017",
                name: "DeepSeek V4.1 Flash 1017",
                cost: { input: 0.15, output: 0.6 },
              },
            ],
          ]),
        },
      ],
      [
        "google",
        {
          id: "google",
          name: "Google",
          modelsByLower: new Map([
            [
              "gemini-3.5-flash",
              {
                id: "gemini-3.5-flash",
                name: "Gemini 3.5 Flash",
                cost: { input: 1.5, output: 9 },
              },
            ],
            [
              "gemma-4-31b-it",
              {
                id: "gemma-4-31b-it",
                name: "Gemma 4 31B IT",
                cost: { input: 0, output: 0 },
              },
            ],
          ]),
        },
      ],
      [
        "__fallback__",
        {
          id: "__fallback__",
          name: "Reference Catalog",
          modelsByLower: new Map([
            [
              "deepseek-v4.1-flash-0910-uncensored",
              {
                id: "deepseek/deepseek-v4.1-flash-0910-uncensored",
                name: "DeepSeek V4.1 Flash 0910 Uncensored",
                cost: { input: 0.33, output: 1.32 },
              },
            ],
            [
              "deepseek-v4-flash-0731-fast",
              {
                id: "deepseek-v4-flash-0731-fast",
                name: "DeepSeek V4 Flash 0731 Fast",
                cost: { input: 0.35, output: 0.7 },
              },
            ],
            [
              "gemini-3-pro-preview",
              {
                id: "gemini-3-pro-preview",
                name: "Gemini 3 Pro Preview",
                cost: { input: 2, output: 12 },
              },
            ],
            [
              "grok-4-1-fast-reasoning",
              {
                id: "grok-4-1-fast-reasoning",
                name: "Grok 4.1 Fast Reasoning",
                cost: { input: 0.2, output: 0.5 },
              },
            ],
            [
              "grok-4-1-fast-non-reasoning",
              {
                id: "grok-4-1-fast-non-reasoning",
                name: "Grok 4.1 Fast Non-Reasoning",
                cost: { input: 0.2, output: 0.5 },
              },
            ],
            [
              "gemma4-31b",
              {
                id: "TEE/gemma4-31b",
                name: "Gemma 4 31B",
                cost: { input: 0.4, output: 1 },
              },
            ],
          ]),
        },
      ],
    ]);

    const dsCands = rankCatalogCandidatesForRawModel(
      richCatalog,
      "volcengine-deepseek-v4-flash-0731",
    );
    expect(dsCands[0]?.key).toBe("deepseek/deepseek-v4-flash");
    expect(dsCands.map((c) => c.key)).not.toContain(
      "__fallback__/deepseek-v4-flash-0731-fast",
    );
    expect(dsCands.map((c) => c.key)).not.toContain(
      "__fallback__/deepseek/deepseek-v4.1-flash-0910-uncensored",
    );

    const geminiCands = rankCatalogCandidatesForRawModel(
      richCatalog,
      "antigravity-gemini-3-pro(high)",
    );
    expect(geminiCands[0]?.key).toBe("__fallback__/gemini-3-pro-preview");

    const grokCands = rankCatalogCandidatesForRawModel(
      richCatalog,
      "grok-4.1-fast",
    );
    expect(
      grokCands.filter((c) => c.key.includes("grok-4-1-fast")),
    ).toHaveLength(1);

    const gemmaCands = rankCatalogCandidatesForRawModel(
      richCatalog,
      "gemma-4-31b",
    );
    expect(gemmaCands.map((c) => c.key)).toEqual([
      "__fallback__/TEE/gemma4-31b",
    ]);
  });

  it("supports single-model mode (1/1 match, 1/1 NONE, 1/1 failure)", async () => {
    const candidates = rankCatalogCandidatesForRawModel(
      sampleCatalog,
      "xopglm52",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        Response.json({
          model: "jev-1.14.0",
          answers: {
            matched_model: {
              type: "choice",
              choice: "zai/glm-5.2",
              confidence: 0.99,
              probabilities: { "zai/glm-5.2": 0.99, NONE: 0.01 },
            },
            should_map: { type: "noul", noul: 0.82 },
          },
        }),
      ),
    );

    const accepted = await evaluateModelPricingWithJev(
      {
        apiBaseUrl: "https://api.example.com",
        apiKey: "sk-test-only",
        models: ["jev-1.14.0"],
        minConfidence: 0.8,
      },
      "xopglm52",
      candidates,
    );
    expect(accepted.ok).toBe(true);
    expect(accepted.matched?.key).toBe("zai/glm-5.2");
    expect(accepted.votes).toBe(1);
    expect(accepted.requiredVotes).toBe(1);

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response("upstream error", { status: 502 })),
    );
    const failed = await evaluateModelPricingWithJev(
      {
        apiBaseUrl: "https://api.example.com",
        apiKey: "sk-test-only",
        models: ["jev-1.14.0"],
        minConfidence: 0.8,
      },
      "xopglm52",
      candidates,
    );
    expect(failed.ok).toBe(false);
    expect(failed.matched).toBeNull();
    expect(failed.failedModels).toBe(1);
  });

  it("handles multi-model consensus and partial failures accurately", () => {
    const candidates = rankCatalogCandidatesForRawModel(
      sampleCatalog,
      "xopglm52",
    );

    // 2/3 agree + 1 fails -> still matched (fault-tolerant quorum).
    const faultTolerantMatch = resolvePricingConsensus(
      candidates,
      [
        makeVote("drex-max-v1.2", {
          choice: "zai/glm-5.2",
          probability: 0.998,
          shouldMapProb: 0.998,
          votedCandidateKey: "zai/glm-5.2",
        }),
        makeVote("subq-snap-1.3", {
          choice: "zai/glm-5.2",
          probability: 0.999,
          shouldMapProb: 0.999,
          votedCandidateKey: "zai/glm-5.2",
        }),
        makeVote("jev-1.14.0", {
          ok: false,
          error: "HTTP 503",
        }),
      ],
      2,
    );
    expect(faultTolerantMatch.ok).toBe(true);
    expect(faultTolerantMatch.matched?.key).toBe("zai/glm-5.2");
    expect(faultTolerantMatch.votes).toBe(2);
    expect(faultTolerantMatch.failedModels).toBe(1);

    // 2/3 NONE + 1 fails -> decisive unmatched (0 + 1 < 2).
    const faultTolerantUnmatched = resolvePricingConsensus(
      candidates,
      [
        makeVote("drex-max-v1.2", { choice: "NONE", probability: 0.99 }),
        makeVote("subq-snap-1.3", { choice: "NONE", probability: 0.98 }),
        makeVote("jev-1.14.0", { ok: false, error: "Timeout" }),
      ],
      2,
    );
    expect(faultTolerantUnmatched.ok).toBe(true);
    expect(faultTolerantUnmatched.matched).toBeNull();
    expect(faultTolerantUnmatched.failedModels).toBe(1);

    // 1/3 match + 1/3 NONE + 1 fails -> inconclusive (1 + 1 >= 2), must NOT cache.
    const inconclusive = resolvePricingConsensus(
      candidates,
      [
        makeVote("drex-max-v1.2", {
          choice: "zai/glm-5.2",
          probability: 0.95,
          shouldMapProb: 0.9,
          votedCandidateKey: "zai/glm-5.2",
        }),
        makeVote("subq-snap-1.3", { choice: "NONE", probability: 0.7 }),
        makeVote("jev-1.14.0", { ok: false, error: "HTTP 500" }),
      ],
      2,
    );
    expect(inconclusive.ok).toBe(false);
    expect(inconclusive.matched).toBeNull();

    // 1/3 match + 2/3 NONE (all ok) -> decisive unmatched.
    const noConsensus = resolvePricingConsensus(
      candidates,
      [
        makeVote("drex-max-v1.2", {
          choice: "zai/glm-5.2",
          probability: 0.85,
          shouldMapProb: 0.7,
          votedCandidateKey: "zai/glm-5.2",
        }),
        makeVote("subq-snap-1.3", { choice: "NONE", probability: 0.9 }),
        makeVote("jev-1.14.0", { choice: "NONE", probability: 0.95 }),
      ],
      2,
    );
    expect(noConsensus.ok).toBe(true);
    expect(noConsensus.matched).toBeNull();
  });

  it("caches catalog matches, consensus matches, and unmatched models without calling AI repeatedly", async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        model?: string;
      };
      // Simulate 1 model failing while the other 2 reach 2/3 consensus!
      if (parsed.model === "jev-1.14.0") {
        return new Response("503", { status: 503 });
      }
      return Response.json({
        model: parsed.model,
        answers: {
          matched_model: {
            type: "choice",
            choice: "zai/glm-5.2",
            confidence: 0.99,
            probabilities: { "zai/glm-5.2": 0.99, NONE: 0.01 },
          },
          should_map: { type: "noul", noul: 0.99 },
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    mocks.prisma.modelPricingCache.findMany.mockResolvedValueOnce([
      {
        rawModel: "already-cached",
        status: "unmatched",
        source: "jev",
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    ]);

    const summary = await resolveAndCacheModels([
      "already-cached",
      "gemini-4-hydrogen-tiered-high",
      "xopglm52",
      "安魂",
      "unknown",
    ]);

    expect(summary).toEqual({
      scanned: 4,
      matchedByCatalog: 1,
      matchedByJev: 1,
      unmatched: 1,
      skippedCached: 1,
      skippedAiDisabled: 0,
      errors: 0,
    });
    // 3 models called once for `xopglm52`; 2 agreed despite 1 failing -> matched!
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.invalidateLeaderboardSnapshots).toHaveBeenCalledTimes(1);
  });

  it("invalidates leaderboard snapshots when forceUnmatched upgrades previously unmatched entries via catalog", async () => {
    mocks.prisma.modelPricingCache.findMany.mockResolvedValueOnce([
      {
        rawModel: "glm-5.2-high",
        status: "unmatched",
        source: "jev",
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    ]);

    const summary = await resolveAndCacheModels(["glm-5.2-high"], {
      forceUnmatched: true,
    });

    expect(summary).toEqual({
      scanned: 1,
      matchedByCatalog: 1,
      matchedByJev: 0,
      unmatched: 0,
      skippedCached: 0,
      skippedAiDisabled: 0,
      errors: 0,
    });
    expect(mocks.invalidateLeaderboardSnapshots).toHaveBeenCalledTimes(1);
  });

  it("tests all configured pricing AI models in parallel", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ answers: { ping: true } }))
        .mockResolvedValueOnce(new Response("bad", { status: 500 })),
    );

    const results = await testPricingAiConnection({
      apiBaseUrl: "https://api.example.com",
      apiKey: "sk-test-only",
      models: ["drex-max-v1.2", "jev-1.14.0"],
    });
    expect(results).toHaveLength(2);
    expect(results[0]?.ok).toBe(true);
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.status).toBe(500);
  });
});
