import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  DimensionTrendChart,
  DimensionTrendTooltipContent,
} from "./dimension-trend-chart";

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

describe("DimensionTrendTooltipContent", () => {
  it("renders date header, total, and sorted breakdown rows with shares", () => {
    const markup = renderToStaticMarkup(
      <DimensionTrendTooltipContent
        active
        label="2026-12-03"
        metric="tokens"
        locale="en"
        payload={[
          {
            payload: {
              label: "2026-12-03",
              start: "2026-12-03T00:00:00.000Z",
              total: 1_500_000,
              breakdown: [
                {
                  key: "zcode",
                  label: "zcode",
                  color: "var(--chart-1)",
                  value: 1_000_000,
                  share: 2 / 3,
                },
                {
                  key: "antigravity",
                  label: "Antigravity",
                  color: "var(--chart-2)",
                  value: 500_000,
                  share: 1 / 3,
                },
              ],
            },
          },
        ]}
      />,
    );

    expect(markup).toContain("2026-12-03");
    expect(markup).toContain("1.5M");
    expect(markup).toContain("zcode");
    expect(markup).toContain("Antigravity");
    expect(markup).toContain("66.7%");
    expect(markup).toContain("33.3%");
  });

  it("renders empty message when the bucket has no breakdown items and hides when inactive", () => {
    expect(
      renderToStaticMarkup(
        <DimensionTrendTooltipContent metric="cost" locale="en" />,
      ),
    ).toBe("");

    const emptyBucket = renderToStaticMarkup(
      <DimensionTrendTooltipContent
        active
        metric="cost"
        locale="en"
        payload={[
          {
            payload: {
              label: "2026-12-03",
              start: "2026-12-03T00:00:00.000Z",
              total: 0,
              breakdown: [],
            },
          },
        ]}
      />,
    );
    expect(emptyBucket).toContain("emptySeries");
  });

  it("renders DimensionTrendChart in both bar and smooth area modes", () => {
    const rows = [
      {
        label: "2026-12-03",
        start: "2026-12-03T00:00:00.000Z",
        total: 1_500_000,
        s_0: 1_000_000,
        s_1: 500_000,
        breakdown: [
          {
            key: "zcode",
            label: "zcode",
            color: "var(--chart-1)",
            value: 1_000_000,
            share: 2 / 3,
          },
          {
            key: "antigravity",
            label: "Antigravity",
            color: "var(--chart-2)",
            value: 500_000,
            share: 1 / 3,
          },
        ],
      },
    ];
    const series = [
      {
        key: "zcode",
        dataKey: "s_0",
        label: "zcode",
        color: "var(--chart-1)",
        total: 1_000_000,
        share: 2 / 3,
        isOthers: false,
      },
      {
        key: "antigravity",
        dataKey: "s_1",
        label: "Antigravity",
        color: "var(--chart-2)",
        total: 500_000,
        share: 1 / 3,
        isOthers: false,
      },
    ];

    const barMarkup = renderToStaticMarkup(
      <DimensionTrendChart
        rows={rows}
        series={series}
        metric="tokens"
        locale="en"
        highlightedKey={null}
        chartType="bar"
      />,
    );
    const areaMarkup = renderToStaticMarkup(
      <DimensionTrendChart
        rows={rows}
        series={series}
        metric="tokens"
        locale="en"
        highlightedKey="zcode"
        chartType="area"
      />,
    );

    expect(barMarkup).toContain("recharts-responsive-container");
    expect(areaMarkup).toContain("recharts-responsive-container");
  });
});
