import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { UsageVisualizationCard } from "./usage-visualization-card";

vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations:
    (namespace?: string) => (key: string, values?: Record<string, number>) => {
      const trendMessages = {
        title: "Daily Trend",
        toolTitle: "By Tool",
        modelTitle: "By Model",
        others: "Others",
        emptySeries: "No usage data in this range.",
        total: "Total",
        cache: "Cache",
        input: "Input",
        output: "Output",
        reasoning: "Reasoning",
        cost: "Est. Cost",
        totalTime: "Total Time",
        emptyCost: "No priced usage in this range.",
        "views.tokens": "Tokens",
        "views.cost": "Cost",
        "views.totalTime": "Time",
      } as const;

      const heatmapMessages = {
        title: "Hourly Activity",
        yearlyTitle: "Yearly Activity",
        yearlyNotice: "365-day all-time activity (ignores filters)",
        activeTimeLegend: "Colored by active time",
        less: "Less",
        more: "More",
        emptyCost: "No priced usage in this range.",
        "metrics.totalTokens": "Tokens",
        "metrics.estimatedCostUsd": "Est. Cost",
        "metrics.activeSeconds": "Time",
        "weekdays.sun": "Sun",
        "weekdays.mon": "Mon",
        "weekdays.tue": "Tue",
        "weekdays.wed": "Wed",
        "weekdays.thu": "Thu",
        "weekdays.fri": "Fri",
        "weekdays.sat": "Sat",
        sessions: `${values?.count ?? 0} sessions`,
      } as const;

      if (namespace === "social.profile") {
        return key;
      }

      const messages =
        namespace === "usage.hourlyHeatmap" ? heatmapMessages : trendMessages;

      return messages[key as keyof typeof messages] ?? key;
    },
}));

describe("UsageVisualizationCard", () => {
  const trendData = [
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
  ];

  const heatmapData = Array.from({ length: 7 * 24 }, (_, index) => ({
    weekday: Math.floor(index / 24),
    hour: index % 24,
    inputTokens: index === 0 ? 1200 : 0,
    outputTokens: index === 0 ? 800 : 0,
    totalTokens: index === 0 ? 2000 : 0,
    estimatedCostUsd: index === 0 ? 1.25 : 0,
    activeSeconds: index === 0 ? 540 : 0,
    sessions: index === 0 ? 3 : 0,
  }));

  it("renders the default trend view with mode controls and bottom legend", () => {
    const markup = renderToStaticMarkup(
      <UsageVisualizationCard
        trendData={trendData}
        heatmapData={heatmapData}
      />,
    );
    const dailyTrendIndex = markup.indexOf("Daily Trend");
    const costIndex = markup.indexOf("Cost");
    const cacheIndex = markup.indexOf("Cache");

    expect(markup).toContain("Daily Trend");
    expect(markup).toContain("Hourly Activity");
    expect(markup).toContain("Tokens");
    expect(markup).toContain("Cost");
    expect(markup).toContain("Time");
    expect(markup).toContain("Cache");
    expect(markup).toContain("Input");
    expect(markup).toContain("Output");
    expect(markup).toContain("Reasoning");
    expect(dailyTrendIndex).toBeGreaterThan(-1);
    expect(costIndex).toBeGreaterThan(dailyTrendIndex);
    expect(cacheIndex).toBeGreaterThan(costIndex);
  });

  it("renders the heatmap view, active time legend, and bottom scale", () => {
    const markup = renderToStaticMarkup(
      <UsageVisualizationCard
        defaultMode="heatmap"
        defaultMetricView="time"
        trendData={trendData}
        heatmapData={heatmapData}
      />,
    );

    expect(markup).toContain("Less");
    expect(markup).toContain("More");
    expect(markup).toContain("Sun 00:00");
    expect(markup).toContain("Colored by active time");
    expect(markup).toContain("3 sessions");
  });

  it("renders the yearly heatmap tab when yearlyHeatmap is provided", () => {
    const markup = renderToStaticMarkup(
      <UsageVisualizationCard
        defaultMode="yearly"
        trendData={trendData}
        heatmapData={heatmapData}
        yearlyHeatmap={{
          locale: "en",
          days: [
            {
              date: "2026-03-24",
              totalTokens: 1500,
              activeSeconds: 300,
              sessions: 1,
              level: 2,
            },
          ],
          lessLabel: "Less",
          moreLabel: "More",
          markdown: "![TokenArena Activity](https://example.com/activity.svg)",
        }}
      />,
    );

    expect(markup).toContain("Yearly Activity");
    expect(markup).toContain("365-day all-time activity (ignores filters)");
    expect(markup).toContain("copyHeatmapMarkdown");
    expect(markup).toContain("2026-03-24");
  });

  it("shows the empty cost state in heatmap mode when no priced data exists", () => {
    const markup = renderToStaticMarkup(
      <UsageVisualizationCard
        defaultMode="heatmap"
        defaultMetricView="cost"
        trendData={trendData}
        heatmapData={heatmapData.map((cell) => ({
          ...cell,
          estimatedCostUsd: 0,
        }))}
      />,
    );

    expect(markup).toContain("No priced usage in this range.");
  });

  it("renders tool and model trend tabs and interactive series legends", () => {
    const toolTrend = {
      series: [
        {
          key: "zcode",
          label: "zcode",
          totalTokens: 1_000_000,
          estimatedCostUsd: 3.5,
          totalSeconds: 1800,
        },
        {
          key: "antigravity",
          label: "Antigravity",
          totalTokens: 500_000,
          estimatedCostUsd: 2.0,
          totalSeconds: 900,
        },
      ],
      points: [
        {
          label: "2026-03-24",
          start: "2026-03-24T00:00:00.000Z",
          totalTokens: 1_500_000,
          estimatedCostUsd: 5.5,
          totalSeconds: 2700,
          byKey: {
            zcode: {
              totalTokens: 1_000_000,
              estimatedCostUsd: 3.5,
              totalSeconds: 1800,
            },
            antigravity: {
              totalTokens: 500_000,
              estimatedCostUsd: 2.0,
              totalSeconds: 900,
            },
          },
        },
      ],
    };
    const modelTrend = {
      series: [
        {
          key: "deepseek-v4.1-flash-1017",
          label: "deepseek-v4.1-flash-1017",
          totalTokens: 1_500_000,
          estimatedCostUsd: 1.2,
          totalSeconds: 0,
        },
      ],
      points: [
        {
          label: "2026-03-24",
          start: "2026-03-24T00:00:00.000Z",
          totalTokens: 1_500_000,
          estimatedCostUsd: 1.2,
          totalSeconds: 0,
          byKey: {
            "deepseek-v4.1-flash-1017": {
              totalTokens: 1_500_000,
              estimatedCostUsd: 1.2,
              totalSeconds: 0,
            },
          },
        },
      ],
    };

    const toolMarkup = renderToStaticMarkup(
      <UsageVisualizationCard
        defaultMode="toolTrend"
        trendData={trendData}
        toolTrend={toolTrend}
        modelTrend={modelTrend}
        heatmapData={heatmapData}
      />,
    );

    expect(toolMarkup).toContain("By Tool");
    expect(toolMarkup).toContain("By Model");
    expect(toolMarkup).toContain("zcode");
    expect(toolMarkup).toContain("Antigravity");
    expect(toolMarkup).toContain("66.7%");
    expect(toolMarkup).toContain(">Time</button>");

    const modelMarkup = renderToStaticMarkup(
      <UsageVisualizationCard
        defaultMode="modelTrend"
        defaultMetricView="time"
        trendData={trendData}
        toolTrend={toolTrend}
        modelTrend={modelTrend}
        heatmapData={heatmapData}
      />,
    );

    expect(modelMarkup).toContain("deepseek-v4.1-flash-1017");
    expect(modelMarkup).not.toContain(">Time</button>");
  });
});
