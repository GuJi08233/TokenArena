import { describe, expect, it } from "vitest";

import type { PricingCatalog } from "./catalog";
import {
  FALLBACK_CATALOG_PROVIDER_ID,
  LOCAL_PRICE_TABLE_PROVIDER_ID,
  MANUAL_PRICE_TABLE_PROVIDER_ID,
} from "./providers";
import {
  buildModelLookupCandidates,
  estimateCostUsd,
  resolveOfficialPricingMatch,
  resolveOfficialPricingProvider,
  resolveOfficialPricingProviderId,
  resolveOfficialPricingProviderIds,
} from "./resolve";

const catalog: PricingCatalog = new Map([
  [
    "anthropic",
    {
      id: "anthropic",
      name: "Anthropic",
      modelsByLower: new Map([
        [
          "claude-opus-4-6",
          {
            id: "claude-opus-4-6",
            name: "Claude Opus 4.6",
            cost: { input: 5, output: 25 },
          },
        ],
        [
          "claude-sonnet-4.5-preview",
          {
            id: "claude-sonnet-4.5-preview",
            name: "Claude Sonnet 4.5 Preview",
            cost: { input: 3, output: 15 },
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
          "minimax-m2.5",
          {
            id: "MiniMax-M2.5",
            name: "MiniMax M2.5",
            cost: {
              input: 0.3,
              output: 1.2,
              cache_read: 0.03,
            },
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
          "kimi-k2.5",
          {
            id: "kimi-k2.5",
            name: "Kimi K2.5",
            cost: {
              input: 0.6,
              output: 3,
              cache_read: 0.1,
            },
          },
        ],
      ]),
    },
  ],
  [
    "alibaba",
    {
      id: "alibaba",
      name: "Alibaba",
      modelsByLower: new Map([
        [
          "qwen-plus",
          {
            id: "qwen-plus",
            name: "Qwen Plus",
            cost: {
              input: 0.4,
              output: 1.2,
              reasoning: 4,
            },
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
        [
          "gemini-4-neon",
          {
            id: "gemini-4-neon",
            name: "Gemini 4 Neon",
            cost: { input: 3, output: 15, cache_read: 0.15 },
          },
        ],
        [
          "gemini-3.8-flash",
          {
            id: "gemini-3.8-flash",
            name: "Gemini 3.8 Flash",
            cost: { input: 0.75, output: 3.75, cache_read: 0.075 },
          },
        ],
        [
          "gemini-4-custom",
          {
            id: "gemini-4-custom",
            name: "Gemini 4 Custom",
            cost: { input: 1, output: 2 },
          },
        ],
        [
          "gemini-4-custom-high",
          {
            id: "gemini-4-custom-high",
            name: "Gemini 4 Custom High",
            cost: { input: 9, output: 18 },
          },
        ],
      ]),
    },
  ],
  [
    "openai",
    {
      id: "openai",
      name: "OpenAI",
      modelsByLower: new Map([
        [
          "gpt-5.4",
          {
            id: "gpt-5.4",
            name: "GPT-5.4",
            cost: { input: 2.5, output: 15 },
          },
        ],
        [
          "o3",
          {
            id: "o3",
            name: "o3",
            cost: { input: 2, output: 8 },
          },
        ],
      ]),
    },
  ],
  [
    "xai",
    {
      id: "xai",
      name: "xAI",
      modelsByLower: new Map([
        [
          "grok-4.20-multi-agent",
          {
            id: "grok-4.20-multi-agent",
            name: "Grok 4.20 Multi-Agent",
            cost: { input: 2, output: 10 },
          },
        ],
      ]),
    },
  ],
  [
    "stepfun-ai",
    {
      id: "stepfun-ai",
      name: "StepFun (Global)",
      modelsByLower: new Map([
        [
          "step-5",
          {
            id: "step-5",
            name: "Step 5",
            cost: { input: 1, output: 2.7, cache_read: 0.1 },
          },
        ],
        [
          "step-5-preview",
          {
            id: "step-5-preview",
            name: "Step 5 Preview",
            cost: { input: 1, output: 2.7, cache_read: 0.1 },
          },
        ],
        [
          "step-tts-2",
          {
            id: "step-tts-2",
            name: "Step TTS 2",
            cost: null,
          },
        ],
        [
          "step-overseas-unpriced",
          {
            id: "step-overseas-unpriced",
            name: "Step Overseas Unpriced",
            cost: null,
          },
        ],
      ]),
    },
  ],
  [
    "stepfun",
    {
      id: "stepfun",
      name: "StepFun (China)",
      modelsByLower: new Map([
        [
          "step-5",
          {
            id: "step-5",
            name: "Step 5",
            cost: { input: 1.05, output: 3, cache_read: 0.105 },
          },
        ],
        [
          "step-cn-only",
          {
            id: "step-cn-only",
            name: "Step CN Only",
            cost: { input: 0.2, output: 0.8 },
          },
        ],
        [
          "step-overseas-unpriced",
          {
            id: "step-overseas-unpriced",
            name: "Step Overseas Unpriced",
            cost: { input: 0.5, output: 1.5 },
          },
        ],
      ]),
    },
  ],
  [
    "xiaomi",
    {
      id: "xiaomi",
      name: "Xiaomi",
      modelsByLower: new Map([
        [
          "mimo-v2.6-pro",
          {
            id: "mimo-v2.6-pro",
            name: "MiMo V2.6 Pro",
            cost: { input: 0.435, output: 0.87, cache_read: 0.0036 },
          },
        ],
      ]),
    },
  ],
  [
    "meta",
    {
      id: "meta",
      name: "Meta",
      modelsByLower: new Map([
        [
          "muse-spark-1.1",
          {
            id: "muse-spark-1.1",
            name: "Muse Spark 1.1",
            cost: { input: 1.25, output: 4.25, cache_read: 0.15 },
          },
        ],
      ]),
    },
  ],
  [
    "volcengine",
    {
      id: "volcengine",
      name: "Volcengine Ark",
      modelsByLower: new Map([
        [
          "doubao-seed-1-6",
          {
            id: "doubao-seed-1-6",
            name: "Doubao Seed 1.6",
            cost: { input: 0.11, output: 0.27 },
          },
        ],
      ]),
    },
  ],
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
        [
          "glm-5.4",
          {
            id: "glm-5.4",
            name: "GLM-5.4",
            cost: { input: 1.4, output: 4.4 },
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
          "deepseek-v4.1-flash",
          {
            id: "deepseek-flash",
            name: "DeepSeek V4.1 Flash 1017",
            cost: {
              input: 0.15,
              output: 0.6,
              reasoning: 0.6,
              cache_read: 0.003,
            },
          },
        ],
        [
          "deepseek-v4-pro",
          {
            id: "deepseek-v4-pro",
            name: "DeepSeek V4 Pro",
            cost: {
              input: 0.66,
              output: 1.98,
              reasoning: 1.98,
              cache_read: 0.022,
            },
          },
        ],
      ]),
    },
  ],
]);

describe("resolveOfficialPricingProviderId", () => {
  it("normalizes model casing before resolving the official provider", () => {
    expect(resolveOfficialPricingProviderId("MiniMax-M2.5")).toBe("minimax");
    expect(resolveOfficialPricingProviderId("Qwen-Plus")).toBe("alibaba");
    expect(resolveOfficialPricingProviderId("step-5")).toBe("stepfun-ai");
    expect(resolveOfficialPricingProviderId("stepaudio-2.5-chat")).toBe(
      "stepfun-ai",
    );
    expect(resolveOfficialPricingProviderId("mimo-v2.6-pro")).toBe("xiaomi");
    expect(resolveOfficialPricingProviderId("muse-spark-1.1")).toBe("meta");
    expect(resolveOfficialPricingProviderId("doubao-seed-1-6")).toBe(
      "volcengine",
    );
    expect(resolveOfficialPricingProviderId("sonar")).toBe("perplexity");
    expect(resolveOfficialPricingProviderId("sonar-pro")).toBe("perplexity");
  });

  it("returns overseas-first priority lists for dual-region providers", () => {
    expect(resolveOfficialPricingProviderIds("step-5")).toEqual([
      "stepfun-ai",
      "stepfun",
    ]);
    expect(resolveOfficialPricingProviderIds("kimi-k2.5")).toEqual([
      "moonshotai",
      "moonshotai-cn",
    ]);
    expect(resolveOfficialPricingProviderIds("glm-5")).toEqual([
      "zai",
      "zhipuai",
    ]);
    expect(resolveOfficialPricingProviderIds("qwen-plus")).toEqual([
      "alibaba",
      "alibaba-cn",
    ]);
    expect(resolveOfficialPricingProviderIds("minimax-m2.5")).toEqual([
      "minimax",
      "minimax-cn",
    ]);
  });
});

describe("resolveOfficialPricingMatch", () => {
  it("matches provider-prefixed model names against official catalog ids", () => {
    expect(
      resolveOfficialPricingMatch(catalog, "moonshotai/kimi-k2.5"),
    ).toEqual(
      expect.objectContaining({
        providerId: "moonshotai",
        modelId: "kimi-k2.5",
        modelName: "Kimi K2.5",
      }),
    );
  });

  it("matches step-5, step-5-preview, and guji/step-5 to overseas StepFun (Global) pricing", () => {
    for (const rawModel of ["step-5", "step-5-preview", "guji/step-5"]) {
      const match = resolveOfficialPricingMatch(catalog, rawModel);
      expect(match).toEqual(
        expect.objectContaining({
          providerId: "stepfun-ai",
          providerName: "StepFun (Global)",
          cost: { input: 1, output: 2.7, cache_read: 0.1 },
        }),
      );
    }
  });

  it("falls back to domestic provider for CN-only models or unpriced overseas models", () => {
    expect(resolveOfficialPricingMatch(catalog, "step-cn-only")).toEqual(
      expect.objectContaining({
        providerId: "stepfun",
        providerName: "StepFun (China)",
        modelId: "step-cn-only",
        cost: { input: 0.2, output: 0.8 },
      }),
    );

    expect(
      resolveOfficialPricingMatch(catalog, "step-overseas-unpriced"),
    ).toEqual(
      expect.objectContaining({
        providerId: "stepfun",
        providerName: "StepFun (China)",
        cost: { input: 0.5, output: 1.5 },
      }),
    );

    expect(resolveOfficialPricingMatch(catalog, "step-tts-2")).toEqual(
      expect.objectContaining({
        providerId: "stepfun-ai",
        modelId: "step-tts-2",
        cost: null,
      }),
    );
  });
});

describe("resolveOfficialPricingProvider", () => {
  it("returns the official provider even when the exact catalog model is not matched", () => {
    expect(
      resolveOfficialPricingProvider(catalog, "moonshotai/kimi-k2.5:latest"),
    ).toEqual({
      providerId: "moonshotai",
      providerName: "Moonshot AI",
    });
  });
});

describe("estimateCostUsd", () => {
  it("falls back to output pricing when reasoning has no dedicated rate", () => {
    const result = estimateCostUsd(
      {
        inputTokens: 100_000,
        outputTokens: 50_000,
        reasoningTokens: 25_000,
        cachedTokens: 10_000,
      },
      {
        input: 0.6,
        output: 3,
        cache_read: 0.1,
      },
    );

    expect(result).not.toBeNull();
    expect(result?.inputUsd).toBeCloseTo(0.06);
    expect(result?.outputUsd).toBeCloseTo(0.15);
    expect(result?.reasoningUsd).toBeCloseTo(0.075);
    expect(result?.cacheUsd).toBeCloseTo(0.001);
    expect(result?.totalUsd).toBeCloseTo(0.286);
  });

  it("uses a dedicated reasoning rate when the catalog provides one", () => {
    const match = resolveOfficialPricingMatch(catalog, "qwen-plus");
    const result = estimateCostUsd(
      {
        inputTokens: 100_000,
        outputTokens: 50_000,
        reasoningTokens: 25_000,
        cachedTokens: 0,
        cacheCreationTokens: 0,
      },
      match?.cost,
    );

    expect(result).not.toBeNull();
    expect(result?.inputUsd).toBeCloseTo(0.04);
    expect(result?.outputUsd).toBeCloseTo(0.06);
    expect(result?.reasoningUsd).toBeCloseTo(0.1);
    expect(result?.cacheUsd).toBeCloseTo(0);
    expect(result?.totalUsd).toBeCloseTo(0.2);
  });

  it("returns null when cost is null from estimateCostUsd", () => {
    expect(
      estimateCostUsd(
        {
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 25,
          cachedTokens: 10,
          cacheCreationTokens: 0,
        },
        null,
      ),
    ).toBeNull();
  });

  it("returns zero cost from estimateCostUsd when all token counts are zero", () => {
    const result = estimateCostUsd(
      {
        inputTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
      },
      { input: 1, output: 2 },
    );

    expect(result).not.toBeNull();
    expect(result?.totalUsd).toBe(0);
    expect(result?.inputUsd).toBe(0);
    expect(result?.outputUsd).toBe(0);
    expect(result?.reasoningUsd).toBe(0);
    expect(result?.cacheUsd).toBe(0);
  });
});

describe("buildModelLookupCandidates", () => {
  it("prices cache reads and writes independently without charging fresh input twice", () => {
    const result = estimateCostUsd(
      {
        inputTokens: 100_000,
        outputTokens: 50_000,
        reasoningTokens: 0,
        cachedTokens: 200_000,
        cacheCreationTokens: 30_000,
      },
      { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
    );
    expect(result?.inputUsd).toBeCloseTo(0.3);
    expect(result?.cacheUsd).toBeCloseTo(0.06);
    expect(result?.cacheCreationUsd).toBeCloseTo(0.1125);
    expect(result?.totalUsd).toBeCloseTo(1.2225);
  });
  it("returns an empty array for an empty string", () => {
    expect(buildModelLookupCandidates("")).toEqual([]);
  });

  it("extracts both segments when model name contains / separator", () => {
    const candidates = buildModelLookupCandidates("anthropic/claude-sonnet-4");
    expect(candidates).toContain("anthropic/claude-sonnet-4");
    expect(candidates).toContain("claude-sonnet-4");
  });

  it("strips the variant suffix when model name contains : separator", () => {
    const candidates = buildModelLookupCandidates("claude-sonnet-4:latest");
    expect(candidates).toContain("claude-sonnet-4");
    expect(candidates).toContain("claude-sonnet-4:latest");
  });
});

describe("resolveOfficialPricingMatch edge cases", () => {
  it("returns null when catalog is null", () => {
    expect(resolveOfficialPricingMatch(null, "claude-sonnet-4")).toBeNull();
  });

  it("returns null when the model is not found in the catalog", () => {
    expect(
      resolveOfficialPricingMatch(catalog, "minimax/unknown-model-xyz"),
    ).toBeNull();
  });
});

describe("resolveOfficialPricingProviderId edge cases", () => {
  it("returns null for an unknown model that matches no provider rule", () => {
    expect(
      resolveOfficialPricingProviderId("totally-unknown-model"),
    ).toBeNull();
  });
});

describe("Claude name aliases", () => {
  it.each([
    "claude-opus-4.6",
    "anthropic/claude-opus-4.6",
    "claude-opus-4-6-thinking",
    "anthropic/claude-opus-4.6-thinking",
    "claude-4.6-opus",
    "anthropic/claude-4.6-opus-20260205",
    "claude-4.6-opus-high-thinking",
    "claude-opus-4-6(xhigh)",
  ])("prices %s as the official dashed id", (rawModel) => {
    expect(resolveOfficialPricingMatch(catalog, rawModel)?.modelId).toBe(
      "claude-opus-4-6",
    );
  });

  it("tries the exact name before any alias", () => {
    expect(buildModelLookupCandidates("anthropic/claude-opus-4.6")).toEqual([
      "anthropic/claude-opus-4.6",
      "claude-opus-4.6",
      "claude-opus-4-6",
    ]);
    expect(
      resolveOfficialPricingMatch(catalog, "claude-sonnet-4.5-preview")
        ?.modelId,
    ).toBe("claude-sonnet-4.5-preview");
  });

  it("leaves other providers' dotted and thinking names untouched", () => {
    expect(buildModelLookupCandidates("kimi-k2.5-thinking")).toEqual([
      "kimi-k2.5-thinking",
    ]);
    expect(resolveOfficialPricingMatch(catalog, "kimi-k2-5")).toBeNull();
  });
});

describe("Effort suffix aliases", () => {
  it.each([
    ["gemini-4-hydrogen-xhigh", "gemini-4-hydrogen"],
    ["gemini-4-hydrogen-medium", "gemini-4-hydrogen"],
    ["gemini-4-neon-xhigh", "gemini-4-neon"],
    ["gemini-3.8-flash-high", "gemini-3.8-flash"],
    ["gemini-3.8-flash-low", "gemini-3.8-flash"],
    ["gemini-3.8-flash-minimal", "gemini-3.8-flash"],
    ["google/gemini-4-hydrogen-xhigh", "gemini-4-hydrogen"],
    ["gemini-4-hydrogen-xhigh:latest", "gemini-4-hydrogen"],
  ])("prices Google effort variant %s as %s with non-zero cost", (rawModel, expectedModelId) => {
    const match = resolveOfficialPricingMatch(catalog, rawModel);
    expect(match?.modelId).toBe(expectedModelId);
    const estimate = estimateCostUsd(
      {
        inputTokens: 100_000,
        outputTokens: 10_000,
        reasoningTokens: 0,
        cachedTokens: 50_000,
      },
      match?.cost,
    );
    expect(estimate?.totalUsd).toBeGreaterThan(0);
  });

  it.each([
    "claude-opus-4.6-high",
    "claude-opus-4-6-xhigh",
    "claude-opus-4.6-max",
    "claude-opus-4.6-thinking-high",
    "claude-opus-4.6-high-thinking",
  ])("prices Claude effort variant %s as claude-opus-4-6", (rawModel) => {
    expect(resolveOfficialPricingMatch(catalog, rawModel)?.modelId).toBe(
      "claude-opus-4-6",
    );
  });

  it.each([
    ["gpt-5.4-high", "gpt-5.4"],
    ["gpt-5.4-xhigh", "gpt-5.4"],
    ["o3-high", "o3"],
    ["grok-4.20-multi-agent-xhigh", "grok-4.20-multi-agent"],
  ])("prices OpenAI and xAI effort variant %s as %s", (rawModel, expectedModelId) => {
    expect(resolveOfficialPricingMatch(catalog, rawModel)?.modelId).toBe(
      expectedModelId,
    );
  });

  it("prefers an exact suffixed catalog entry over the stripped base model", () => {
    const match = resolveOfficialPricingMatch(catalog, "gemini-4-custom-high");
    expect(match?.modelId).toBe("gemini-4-custom-high");
    expect(match?.cost?.input).toBe(9);
  });

  it("does not strip non-effort providers or reduce names to bare family prefixes", () => {
    expect(buildModelLookupCandidates("mistral-medium")).toEqual([
      "mistral-medium",
    ]);
    expect(buildModelLookupCandidates("qwen4-max")).toEqual(["qwen4-max"]);
    expect(buildModelLookupCandidates("kimi-k2.5-thinking")).toEqual([
      "kimi-k2.5-thinking",
    ]);
    expect(buildModelLookupCandidates("gemini-high")).toEqual(["gemini-high"]);
    expect(buildModelLookupCandidates("claude-high")).toEqual(["claude-high"]);
  });
});

describe("Date snapshot and DeepSeek aliases", () => {
  it.each([
    ["deepseek-v4.1-flash-1017", "deepseek-flash", 0.15],
    ["deepseek-v4.1-flash-0910", "deepseek-flash", 0.15],
    ["deepseek-v4-1-flash-1017", "deepseek-flash", 0.15],
    ["deepseek-v4-1-flash-261017", "deepseek-flash", 0.15],
    ["deepseek/deepseek-v4.1-flash-1017", "deepseek-flash", 0.15],
    ["deepseek-v4.1-flash-1017-high", "deepseek-flash", 0.15],
    ["deepseek-v4-pro-0813", "deepseek-v4-pro", 0.66],
    ["claude-opus-4-6-20260514", "claude-opus-4-6", 5],
    ["gpt-5.4-2026-03-05", "gpt-5.4", 2.5],
  ])("resolves dated snapshot %s to %s", (rawModel, expectedModelId, expectedInput) => {
    const match = resolveOfficialPricingMatch(catalog, rawModel);
    expect(match?.modelId).toBe(expectedModelId);
    expect(match?.cost?.input).toBe(expectedInput);
  });

  it("prefers an exact dated catalog entry over the date-stripped base model", () => {
    const datedCatalog: PricingCatalog = new Map([
      [
        "deepseek",
        {
          id: "deepseek",
          name: "DeepSeek",
          modelsByLower: new Map([
            [
              "deepseek-v4.1-flash",
              {
                id: "deepseek-v4.1-flash",
                name: "Base",
                cost: { input: 0.1, output: 0.4 },
              },
            ],
            [
              "deepseek-v4.1-flash-1017",
              {
                id: "deepseek-v4.1-flash-1017",
                name: "Dated",
                cost: { input: 0.15, output: 0.6 },
              },
            ],
          ]),
        },
      ],
    ]);

    const match = resolveOfficialPricingMatch(
      datedCatalog,
      "deepseek-v4.1-flash-1017",
    );
    expect(match?.modelId).toBe("deepseek-v4.1-flash-1017");
    expect(match?.cost?.input).toBe(0.15);
  });

  it("resolves <model>-<effort>-<date> models after stripping date snapshot suffix", () => {
    expect(
      resolveOfficialPricingMatch(catalog, "gpt-5.4-high-2026-03-05")?.modelId,
    ).toBe("gpt-5.4");
    expect(
      resolveOfficialPricingMatch(catalog, "deepseek-v4.1-flash-high-1017")
        ?.modelId,
    ).toBe("deepseek-flash");
  });

  it("resolves provider:model colon identifiers while still prioritizing pre-colon variants", () => {
    expect(
      resolveOfficialPricingMatch(catalog, "poco:grok-4.20-multi-agent")
        ?.modelId,
    ).toBe("grok-4.20-multi-agent");
    expect(
      resolveOfficialPricingMatch(catalog, "openai:gpt-5.4")?.modelId,
    ).toBe("gpt-5.4");
    expect(
      resolveOfficialPricingMatch(catalog, "anthropic:claude-opus-4.6")
        ?.modelId,
    ).toBe("claude-opus-4-6");
    expect(
      resolveOfficialPricingMatch(catalog, "poco:grok-4.20-multi-agent-xhigh")
        ?.modelId,
    ).toBe("grok-4.20-multi-agent");
    // Pre-colon variant still wins before post-colon.
    expect(
      resolveOfficialPricingMatch(catalog, "claude-opus-4-6:thinking")?.modelId,
    ).toBe("claude-opus-4-6");
  });

  it("does not short-circuit on an unpriced exact catalog entry when a priced alias exists", () => {
    const partialCatalog: PricingCatalog = new Map([
      [
        "anthropic",
        {
          id: "anthropic",
          name: "Anthropic",
          modelsByLower: new Map([
            [
              "claude-opus-4-6-20260514",
              {
                id: "claude-opus-4-6-20260514",
                name: "Claude Opus 4.6 Snapshot",
                cost: null,
              },
            ],
            [
              "claude-opus-4-6",
              {
                id: "claude-opus-4-6",
                name: "Claude Opus 4.6",
                cost: { input: 5, output: 25 },
              },
            ],
          ]),
        },
      ],
    ]);

    const match = resolveOfficialPricingMatch(
      partialCatalog,
      "claude-opus-4-6-20260514",
    );
    expect(match?.modelId).toBe("claude-opus-4-6");
    expect(match?.cost).toEqual({ input: 5, output: 25 });
  });

  it("enforces dash boundaries for OpenAI o1/o3/o4 prefix rules", () => {
    expect(resolveOfficialPricingProviderId("o1")).toBe("openai");
    expect(resolveOfficialPricingProviderId("o1-mini")).toBe("openai");
    expect(resolveOfficialPricingProviderId("o3")).toBe("openai");
    expect(resolveOfficialPricingProviderId("o3-high")).toBe("openai");
    expect(resolveOfficialPricingProviderId("o4")).toBe("openai");
    expect(resolveOfficialPricingProviderId("o4-mini")).toBe("openai");
    expect(resolveOfficialPricingProviderId("gpt-oss-120b")).toBe("openai");

    expect(resolveOfficialPricingProviderId("o100")).toBeNull();
    expect(resolveOfficialPricingProviderId("o365")).toBeNull();
    expect(resolveOfficialPricingProviderId("o4k")).toBeNull();
  });

  it("resolves Gemini tiered/effort chains, bracket tags, and relay channel suffixes", () => {
    expect(
      resolveOfficialPricingMatch(catalog, "gemini-4-hydrogen-tiered-high"),
    ).toEqual(
      expect.objectContaining({
        providerId: "google",
        modelId: "gemini-4-hydrogen",
        cost: { input: 1.5, output: 7.5, cache_read: 0.075 },
      }),
    );
    expect(
      resolveOfficialPricingMatch(catalog, "gemini-4-hydrogen-tiered")?.modelId,
    ).toBe("gemini-4-hydrogen");
    expect(
      resolveOfficialPricingMatch(catalog, "deepseek-v4-pro[1m]")?.modelId,
    ).toBe("deepseek-v4-pro");
    expect(
      resolveOfficialPricingMatch(catalog, "deepseek-v4.1-flash-free")?.modelId,
    ).toBe("deepseek-flash");
    expect(
      resolveOfficialPricingMatch(
        catalog,
        "deepseek-v4-1-flash-1017-uncensored",
      )?.modelId,
    ).toBe("deepseek-flash");
  });

  it("normalizes whitespace-separated model names and extended effort suffixes deterministically", () => {
    expect(
      resolveOfficialPricingMatch(catalog, "sepia/deepseek v4.1 flash"),
    ).toEqual(
      expect.objectContaining({
        providerId: "deepseek",
        modelId: "deepseek-flash",
        cost: {
          input: 0.15,
          output: 0.6,
          reasoning: 0.6,
          cache_read: 0.003,
        },
      }),
    );
    expect(resolveOfficialPricingMatch(catalog, "sepia/glm 5.4")).toEqual(
      expect.objectContaining({
        providerId: "zai",
        modelId: "glm-5.4",
        cost: { input: 1.4, output: 4.4 },
      }),
    );
    expect(resolveOfficialPricingMatch(catalog, "glm-5.2-high")).toEqual(
      expect.objectContaining({
        providerId: "zai",
        modelId: "glm-5.2",
        cost: { input: 1.4, output: 4.4 },
      }),
    );
    expect(
      resolveOfficialPricingMatch(catalog, "kimi-k2.5-high")?.modelId,
    ).toBe("kimi-k2.5");
    expect(
      resolveOfficialPricingMatch(catalog, "minimax-m2.5-high")?.modelId,
    ).toBe("MiniMax-M2.5");
    expect(
      resolveOfficialPricingMatch(catalog, "deepseek-v4-pro-max")?.modelId,
    ).toBe("deepseek-v4-pro");
    expect(
      resolveOfficialPricingMatch(catalog, "deepseek/deepseek-v4-pro-max")
        ?.modelId,
    ).toBe("deepseek-v4-pro");
    expect(
      resolveOfficialPricingMatch(
        catalog,
        "deepseek-v4.1-flash-expires-on-0910",
      )?.modelId,
    ).toBe("deepseek-flash");
    expect(resolveOfficialPricingMatch(catalog, "gpt-5.4(high)")?.modelId).toBe(
      "gpt-5.4",
    );
    expect(
      resolveOfficialPricingMatch(catalog, "gpt-5.4(xhigh)")?.modelId,
    ).toBe("gpt-5.4");
    // Must not strip `-max` down to bare `deepseek` or touch non-DeepSeek `-max` tiers.
    expect(buildModelLookupCandidates("deepseek-max")).toEqual([
      "deepseek-max",
    ]);
    expect(buildModelLookupCandidates("minimax-h3-max")).toEqual([
      "minimax-h3-max",
    ]);
  });

  it("applies strict precedence: manual > official > fallback > local price table", () => {
    const layeredCatalog: PricingCatalog = new Map([
      ...catalog.entries(),
      [
        FALLBACK_CATALOG_PROVIDER_ID,
        {
          id: FALLBACK_CATALOG_PROVIDER_ID,
          name: "Reference Catalog",
          modelsByLower: new Map([
            [
              "mimo-v2.5-pro",
              {
                id: "mimo-v2.5-pro",
                name: "MiMo V2.5 Pro",
                cost: { input: 0.435, output: 0.87 },
              },
            ],
            [
              "nex-n2.6",
              {
                id: "nex-agi/nex-n2.6",
                name: "Nex N2.6",
                cost: { input: 0.15, output: 0.5 },
              },
            ],
            [
              "claude-3-7-sonnet",
              {
                id: "claude-3.7-sonnet",
                name: "Anthropic: Claude 3.7 Sonnet",
                cost: {
                  input: 3,
                  output: 15,
                  cache_read: 0.3,
                  cache_write: 3.75,
                },
              },
            ],
          ]),
        },
      ],
      [
        LOCAL_PRICE_TABLE_PROVIDER_ID,
        {
          id: LOCAL_PRICE_TABLE_PROVIDER_ID,
          name: "Cached Price Table",
          modelsByLower: new Map([
            [
              "xopglm52",
              {
                id: "glm-5.2",
                name: "GLM-5.2",
                cost: { input: 1.4, output: 4.4 },
                resolvedProviderId: "zai",
                resolvedProviderName: "Z.AI",
              },
            ],
          ]),
        },
      ],
      [
        MANUAL_PRICE_TABLE_PROVIDER_ID,
        {
          id: MANUAL_PRICE_TABLE_PROVIDER_ID,
          name: "Manual Override",
          modelsByLower: new Map([
            [
              "gemini-4-hydrogen",
              {
                id: "gemini-4-hydrogen",
                name: "Gemini 4 Hydrogen (Custom)",
                cost: { input: 2.0, output: 10.0 },
                resolvedProviderId: "google",
                resolvedProviderName: "Google",
              },
            ],
          ]),
        },
      ],
    ]);

    expect(
      resolveOfficialPricingMatch(layeredCatalog, "gemini-4-hydrogen")?.cost,
    ).toEqual({ input: 2.0, output: 10.0 });
    expect(
      resolveOfficialPricingMatch(layeredCatalog, "mimo-v2.5-pro"),
    ).toEqual(
      expect.objectContaining({
        providerId: FALLBACK_CATALOG_PROVIDER_ID,
        modelId: "mimo-v2.5-pro",
        cost: { input: 0.435, output: 0.87 },
      }),
    );
    expect(
      resolveOfficialPricingMatch(layeredCatalog, "moss/nex-n2.6")?.cost,
    ).toEqual({ input: 0.15, output: 0.5 });
    expect(resolveOfficialPricingMatch(layeredCatalog, "xopglm52")).toEqual(
      expect.objectContaining({
        providerId: "zai",
        providerName: "Z.AI",
        modelId: "glm-5.2",
        cost: { input: 1.4, output: 4.4 },
      }),
    );
    expect(resolveOfficialPricingProvider(layeredCatalog, "xopglm52")).toEqual({
      providerId: "zai",
      providerName: "Z.AI",
    });
    expect(
      resolveOfficialPricingMatch(layeredCatalog, "claude-3-7-sonnet-20250219"),
    ).toEqual(
      expect.objectContaining({
        providerId: FALLBACK_CATALOG_PROVIDER_ID,
        modelId: "claude-3.7-sonnet",
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
      }),
    );
  });
});
