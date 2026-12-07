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
