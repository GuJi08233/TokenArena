import { describe, expect, it } from "vitest";

import type { PricingCatalog } from "./catalog";
import {
  buildModelLookupCandidates,
  estimateCostUsd,
  resolveOfficialPricingMatch,
  resolveOfficialPricingProvider,
  resolveOfficialPricingProviderId,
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
]);

describe("resolveOfficialPricingProviderId", () => {
  it("normalizes model casing before resolving the official provider", () => {
    expect(resolveOfficialPricingProviderId("MiniMax-M2.5")).toBe("minimax");
    expect(resolveOfficialPricingProviderId("Qwen-Plus")).toBe("alibaba");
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
