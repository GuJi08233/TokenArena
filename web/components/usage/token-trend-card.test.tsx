import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { TokenTrendCard, TokenTrendTooltipContent } from "./token-trend-card";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) =>
    ({
      title: "Daily Trend",
      total: "Total",
      cache: "Cache",
      cacheCreation: "Cache write",
      cacheHitRate: "Cache hit rate",
      input: "Input",
      output: "Output",
      reasoning: "Reasoning",
      cost: "Est. Cost",
      totalTime: "Total Time",
      emptyCost: "No priced usage in this range.",
      emptyHitRate: "No input-side usage in this range.",
      chartTypeLabel: "Chart style",
      "chartTypes.bar": "Bar",
      "chartTypes.area": "Curve",
      "views.tokens": "Tokens",
      "views.cost": "Cost",
      "views.totalTime": "Time",
      "views.hitRate": "Hit Rate",
      "summary.tokens": "Tokens",
      "summary.cost": "Cost",
      "summary.totalTime": "Time",
    })[key] ?? key,
}));

describe("TokenTrendCard", () => {
  it("renders token view with the inline legend and view controls", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendCard
        data={[
          {
            label: "2026-03-24",
            start: "2026-03-24T00:00:00.000Z",
            totalTokens: 1500000,
            inputTokens: 700000,
            outputTokens: 500000,
            reasoningTokens: 200000,
            cachedTokens: 100000,
            cacheCreationTokens: 0,
            estimatedCostUsd: 12.5,
            totalSeconds: 3600,
          },
        ]}
      />,
    );

    expect(markup).toContain("Tokens");
    expect(markup).toContain("Cost");
    expect(markup).toContain("Time");
    expect(markup).toContain("Cache");
    expect(markup).toContain("Input");
    expect(markup).toContain("Output");
    expect(markup).toContain("Reasoning");
    expect(markup).not.toContain("$12.50");
    for (const slot of [1, 2, 3, 4, 5]) {
      expect(markup).toContain(`background-color:var(--chart-${slot})`);
    }
    expect(markup).not.toContain("opacity:");
  });

  it("renders a cost chart when switched to cost view", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendCard
        defaultMetricView="cost"
        data={[
          {
            label: "2026-03-24",
            start: "2026-03-24T00:00:00.000Z",
            totalTokens: 150,
            inputTokens: 70,
            outputTokens: 50,
            reasoningTokens: 20,
            cachedTokens: 10,
            cacheCreationTokens: 0,
            estimatedCostUsd: 1.25,
            totalSeconds: 1800,
          },
        ]}
      />,
    );

    expect(markup).toContain("Est. Cost");
    expect(markup).toContain("background-color:var(--chart-2)");
    expect(markup).not.toContain("No priced usage in this range.");
  });

  it("renders a total-time chart when switched to time view", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendCard
        defaultMetricView="totalTime"
        data={[
          {
            label: "2026-03-24",
            start: "2026-03-24T00:00:00.000Z",
            totalTokens: 150,
            inputTokens: 70,
            outputTokens: 50,
            reasoningTokens: 20,
            cachedTokens: 10,
            cacheCreationTokens: 0,
            estimatedCostUsd: 1.25,
            totalSeconds: 3660,
          },
        ]}
      />,
    );

    expect(markup).toContain("Time");
    expect(markup).toContain("background-color:var(--chart-3)");
  });

  it("shows an empty state for cost view when there is no priced data", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendCard
        defaultMetricView="cost"
        data={[
          {
            label: "2026-03-24",
            start: "2026-03-24T00:00:00.000Z",
            totalTokens: 150,
            inputTokens: 70,
            outputTokens: 50,
            reasoningTokens: 20,
            cachedTokens: 10,
            cacheCreationTokens: 0,
            estimatedCostUsd: 0,
            totalSeconds: 1800,
          },
        ]}
      />,
    );

    expect(markup).toContain("No priced usage in this range.");
  });

  it("renders plain-text tooltip rows for total, cache, input, output, reasoning, cost, and time", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendTooltipContent
        active
        label="2026-03-24"
        locale="en"
        view="tokens"
        payload={[
          {
            payload: {
              label: "2026-03-24",
              start: "2026-03-24T00:00:00.000Z",
              totalTokens: 1500000,
              inputTokens: 700000,
              outputTokens: 500000,
              cachedTokens: 300000,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 1.25,
              totalSeconds: 3600,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Total");
    expect(markup).toContain("Cache");
    expect(markup).toContain("Cache hit rate");
    expect(markup).toContain("Input");
    expect(markup).toContain("Output");
    expect(markup).toContain("Reasoning");
    expect(markup).toContain("Est. Cost");
    expect(markup).toContain("Total Time");
    expect(markup).toContain("1.5M");
    expect(markup).toContain("300K");
    expect(markup).toContain("30.0%");
    expect(markup).toContain("700K");
    expect(markup).toContain("500K");
    expect(markup).toContain("0");
    expect(markup).toContain("$1.25");
    expect(markup).toContain("1h");
    expect(markup).toContain("background-color:var(--foreground)");
    for (const slot of [1, 2, 3, 4, 5]) {
      expect(markup).toContain(`background-color:var(--chart-${slot})`);
    }
    expect(markup).not.toContain("opacity:");
  });

  it("renders plain-text tooltip rows for time view", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendTooltipContent
        active
        label="2026-03-24"
        locale="en"
        view="totalTime"
        payload={[
          {
            payload: {
              label: "2026-03-24",
              start: "2026-03-24T00:00:00.000Z",
              totalTokens: 150,
              inputTokens: 70,
              outputTokens: 50,
              cachedTokens: 10,
              cacheCreationTokens: 0,
              reasoningTokens: 20,
              estimatedCostUsd: 1.25,
              totalSeconds: 3660,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Total Time");
    expect(markup).toContain("1h 1m");
    expect(markup).toContain("Total");
    expect(markup).toContain("150");
    expect(markup).toContain("Est. Cost");
    expect(markup).toContain("$1.25");
    expect(markup).toContain("background-color:var(--chart-3)");
  });

  it("omits cache hit rate in tokens tooltip when input-side tokens are zero", () => {
    const markup = renderToStaticMarkup(
      <TokenTrendTooltipContent
        active
        label="2026-03-24"
        locale="en"
        view="tokens"
        payload={[
          {
            payload: {
              label: "2026-03-24",
              start: "2026-03-24T00:00:00.000Z",
              totalTokens: 500,
              inputTokens: 0,
              outputTokens: 500,
              cachedTokens: 0,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0.5,
              totalSeconds: 120,
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("Total");
    expect(markup).not.toContain("Cache hit rate");
  });

  it("supports bar/curve chart switcher and cache hit rate view & tooltip", () => {
    const cardMarkup = renderToStaticMarkup(
      <TokenTrendCard
        defaultMetricView="hitRate"
        defaultChartType="area"
        data={[
          {
            label: "2026-03-24",
            start: "2026-03-24T00:00:00.000Z",
            totalTokens: 1000,
            inputTokens: 100,
            outputTokens: 100,
            reasoningTokens: 0,
            cachedTokens: 800,
            cacheCreationTokens: 0,
            estimatedCostUsd: 0.5,
            totalSeconds: 120,
          },
        ]}
      />,
    );

    expect(cardMarkup).toContain("Chart style");
    expect(cardMarkup).toContain("Bar");
    expect(cardMarkup).toContain("Curve");
    expect(cardMarkup).toContain("Hit Rate");
    expect(cardMarkup).toContain("Cache hit rate");

    const tooltipMarkup = renderToStaticMarkup(
      <TokenTrendTooltipContent
        active
        label="2026-03-24"
        locale="en"
        view="hitRate"
        payload={[
          {
            payload: {
              label: "2026-03-24",
              start: "2026-03-24T00:00:00.000Z",
              totalTokens: 1000,
              inputTokens: 100,
              outputTokens: 100,
              cachedTokens: 800,
              cacheCreationTokens: 0,
              reasoningTokens: 0,
              estimatedCostUsd: 0.5,
              totalSeconds: 120,
            },
          },
        ]}
      />,
    );

    expect(tooltipMarkup).toContain("Cache hit rate");
    expect(tooltipMarkup).toContain("88.9%");
    expect(tooltipMarkup).toContain("Cache");
    expect(tooltipMarkup).toContain("Input");
  });
});
