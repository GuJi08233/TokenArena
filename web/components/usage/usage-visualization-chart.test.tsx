import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  formatTrendAxisValue,
  UsageVisualizationChart,
} from "./usage-visualization-chart";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const sampleData = [
  {
    label: "2026-12-01",
    start: "2026-12-01T00:00:00.000Z",
    totalTokens: 1_500_000,
    inputTokens: 200_000,
    outputTokens: 100_000,
    reasoningTokens: 50_000,
    cachedTokens: 1_100_000,
    cacheCreationTokens: 50_000,
    estimatedCostUsd: 4.5,
    totalSeconds: 1800,
  },
  {
    label: "2026-12-02",
    start: "2026-12-02T00:00:00.000Z",
    totalTokens: 2_000_000,
    inputTokens: 250_000,
    outputTokens: 150_000,
    reasoningTokens: 100_000,
    cachedTokens: 1_450_000,
    cacheCreationTokens: 50_000,
    estimatedCostUsd: 6.2,
    totalSeconds: 2400,
  },
];

describe("UsageVisualizationChart", () => {
  it("formats axis ticks for tokens, cost, totalTime, and hitRate", () => {
    expect(formatTrendAxisValue(1_500_000, "tokens", "en")).toBe("1.5M");
    expect(formatTrendAxisValue(12.5, "cost", "en")).toBe("$12.50");
    expect(formatTrendAxisValue(3660, "totalTime", "en")).toBe("1h1m");
    expect(formatTrendAxisValue(0.925, "hitRate", "en")).toBe("92.5%");
  });

  it("renders bar and smooth area charts for all metric views", () => {
    for (const view of ["tokens", "cost", "totalTime", "hitRate"] as const) {
      const barMarkup = renderToStaticMarkup(
        <UsageVisualizationChart
          data={sampleData}
          locale="en"
          view={view}
          chartType="bar"
        />,
      );
      const areaMarkup = renderToStaticMarkup(
        <UsageVisualizationChart
          data={sampleData}
          locale="en"
          view={view}
          chartType="area"
        />,
      );

      expect(barMarkup).toContain("recharts-responsive-container");
      expect(areaMarkup).toContain("recharts-responsive-container");
    }
  });
});
