// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BreakdownRow, ModelPricingRow } from "@/lib/usage/types";
import {
  buildDimensionDistributionModel,
  ToolModelOverviewSection,
} from "./tool-model-overview-section";
import { OTHERS_KEY } from "./usage-chart-palette";

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  searchParams: new URLSearchParams("preset=7d"),
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => mocks.searchParams,
}));

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({
    replace: mocks.replace,
  }),
}));

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    () =>
    (key: string, values?: Record<string, number | string>): string => {
      const messages: Record<string, string> = {
        toolsTitle: "Tool Usage",
        modelsTitle: "Model Usage",
        toolsCount: `${values?.count ?? 0} tools`,
        modelsCount: `${values?.count ?? 0} models`,
        topTool: "Top tool",
        topModel: "Top model",
        activeTools: "Active tools",
        usedModels: "Models used",
        top3Share: "Top 3 share",
        pricedModels: "Priced models",
        cacheHitRate: "Cache hit",
        totalSessions: "Sessions",
        totalTokens: "Total Tokens",
        estimatedCost: "Est. Cost",
        totalTime: "Total Time",
        "views.tokens": "Tokens",
        "views.cost": "Cost",
        "views.time": "Time",
        others: "Others",
        othersCount: `Others (${values?.count ?? 0})`,
        showAll: `Show all (${values?.count ?? 0})`,
        showLess: "Show less",
        unpriced: "Unpriced",
        filteredBadge: `${values?.count ?? 0} selected`,
        clickHint: "Click any item or slice to filter",
        sessions: `${values?.count ?? 0} sessions`,
        messages: `${values?.count ?? 0} msgs`,
        activeTime: `Active ${values?.value ?? ""}`,
        totalSpan: `Span ${values?.value ?? ""}`,
        input: `In ${values?.value ?? ""}`,
        output: `Out ${values?.value ?? ""}`,
        reasoning: `Reason ${values?.value ?? ""}`,
        cache: `Cache ${values?.value ?? ""}`,
        cacheWithHitRate: `Cache ${values?.value ?? ""} (${values?.rate ?? ""})`,
        cacheHitInline: `Cache hit ${values?.rate ?? ""}`,
        emptyTools: "No tool usage in this range.",
        emptyModels: "No model usage in this range.",
        emptyCost: "No priced usage in this range.",
        emptyTime: "No session duration data in this range.",
        tokens: `${values?.value ?? ""} Tokens`,
      };

      return messages[key] ?? key;
    },
}));

function makeRow(
  key: string,
  overrides: Partial<BreakdownRow> = {},
): BreakdownRow {
  return {
    key,
    name: key,
    totalTokens: 1_000_000,
    inputTokens: 200_000,
    outputTokens: 100_000,
    reasoningTokens: 50_000,
    cachedTokens: 600_000,
    cacheCreationTokens: 50_000,
    estimatedCostUsd: 2.5,
    activeSeconds: 600,
    totalSeconds: 1200,
    sessions: 5,
    messages: 40,
    userMessages: 15,
    share: 0.5,
    ...overrides,
  };
}

describe("buildDimensionDistributionModel", () => {
  it("groups donut slices beyond top 6 into Others while keeping every ranked row", () => {
    const rows = Array.from({ length: 8 }, (_, index) =>
      makeRow(`model-${index + 1}`, {
        totalTokens: (8 - index) * 100_000,
        estimatedCostUsd: (index + 1) * 1.5,
      }),
    );

    const model = buildDimensionDistributionModel({
      rows,
      metric: "tokens",
      othersLabel: "Others",
      unpricedModelKeys: new Set(["model-8"]),
    });

    expect(model.rows).toHaveLength(8);
    expect(model.slices).toHaveLength(7);
    expect(model.slices.at(-1)?.key).toBe(OTHERS_KEY);
    expect(model.rows[6]?.sliceKey).toBe(OTHERS_KEY);
    expect(model.rows[7]?.unpriced).toBe(true);
    expect(model.othersCount).toBe(2);
    expect(model.top3Share).toBeCloseTo((800 + 700 + 600) / 3600, 6);
  });
});

describe("ToolModelOverviewSection", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    container.remove();
  });

  it("renders tool and model cards with full names, expand toggle, and click-to-filter", async () => {
    const tools = [
      makeRow("zcode", {
        name: "zcode",
        totalTokens: 12_000_000,
        sessions: 14,
      }),
      makeRow("antigravity", {
        name: "Antigravity",
        totalTokens: 6_000_000,
        sessions: 8,
      }),
    ];
    const models = Array.from({ length: 8 }, (_, index) =>
      makeRow(
        index === 0 ? "deepseek-v4.1-flash-1017" : `custom-model-${index + 1}`,
        {
          totalTokens: (8 - index) * 1_000_000,
          estimatedCostUsd: index === 7 ? 0 : (8 - index) * 1.2,
        },
      ),
    );
    const modelPricingRows: ModelPricingRow[] = models.map((row, index) => ({
      rawModel: row.key,
      pricingProviderId: index === 7 ? null : "deepseek",
      pricingProviderName: index === 7 ? null : "DeepSeek",
      matchedModelId: index === 7 ? null : row.key,
      matchedModelName: index === 7 ? null : row.key,
      inputRateUsdPerMillion: index === 7 ? null : 0.15,
      outputRateUsdPerMillion: index === 7 ? null : 0.6,
      reasoningRateUsdPerMillion: null,
      cacheRateUsdPerMillion: null,
      cacheCreationRateUsdPerMillion: null,
      totalTokens: row.totalTokens,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      reasoningTokens: row.reasoningTokens,
      cachedTokens: row.cachedTokens,
      cacheCreationTokens: row.cacheCreationTokens,
      estimatedCostUsd: index === 7 ? null : row.estimatedCostUsd,
      estimatedInputUsd: null,
      estimatedOutputUsd: null,
      estimatedReasoningUsd: null,
      estimatedCacheUsd: null,
      estimatedCacheCreationUsd: null,
    }));

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ToolModelOverviewSection
          tools={tools}
          models={models}
          modelPricingRows={modelPricingRows}
          activeFilters={{ source: ["zcode"] }}
        />,
      );
    });

    expect(container.textContent).toContain("Tool Usage");
    expect(container.textContent).toContain("Model Usage");
    expect(container.textContent).toContain("deepseek-v4.1-flash-1017");
    expect(container.textContent).toContain("1 selected");
    expect(container.textContent).toContain("7/8");
    expect(container.textContent).toContain("Show all (8)");
    expect(container.textContent).not.toContain("custom-model-8");

    const showAllButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("Show all (8)"),
    );
    expect(showAllButton).toBeTruthy();

    await act(async () => {
      showAllButton?.click();
    });

    expect(container.textContent).toContain("custom-model-8");
    expect(container.textContent).toContain("Unpriced");
    expect(container.textContent).toContain("Show less");

    const modelButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("deepseek-v4.1-flash-1017"),
    );
    await act(async () => {
      modelButton?.click();
    });

    expect(mocks.replace).toHaveBeenCalledWith(
      "/usage?preset=7d&model=deepseek-v4.1-flash-1017",
    );

    await act(async () => {
      root.unmount();
    });
  });

  it("renders empty states for empty lists, unpriced cost mode, and zero-duration time mode", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ToolModelOverviewSection
          tools={[
            makeRow("zcode", {
              estimatedCostUsd: 0,
              totalSeconds: 0,
              activeSeconds: 0,
            }),
          ]}
          models={[]}
          defaultToolMetric="time"
          defaultModelMetric="cost"
        />,
      );
    });

    expect(container.textContent).toContain(
      "No session duration data in this range.",
    );
    expect(container.textContent).toContain("No model usage in this range.");

    const costButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent === "Cost",
    );
    await act(async () => {
      costButton?.click();
    });

    expect(container.textContent).toContain("No priced usage in this range.");

    await act(async () => {
      root.unmount();
    });
  });

  it("uses custom basePath when toggling a tool or model filter", async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ToolModelOverviewSection
          basePath="/admin/users/user-9/usage"
          tools={[makeRow("codex", { name: "Codex" })]}
          models={[makeRow("gpt-5.4", { name: "gpt-5.4" })]}
        />,
      );
    });

    const modelButton = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.includes("gpt-5.4"),
    );
    await act(async () => {
      modelButton?.click();
    });

    expect(mocks.replace).toHaveBeenCalledWith(
      "/admin/users/user-9/usage?preset=7d&model=gpt-5.4",
    );

    await act(async () => {
      root.unmount();
    });
  });
});
