import { describe, expect, it } from "vitest";

import type { DimensionTrendData } from "@/lib/usage/types";
import { buildDimensionTrendChartModel } from "./dimension-trend-series";
import { DIMENSION_OTHERS_COLOR, OTHERS_KEY } from "./usage-chart-palette";

function makeTrendData(count: number): DimensionTrendData {
  const series = Array.from({ length: count }, (_, index) => ({
    key: `deepseek-v4.${index + 1}-flash-1017`,
    label: `deepseek-v4.${index + 1}-flash-1017`,
    totalTokens: (count - index) * 1000,
    estimatedCostUsd: (index + 1) * 2.5,
    totalSeconds: (count - index) * 60,
  }));

  const byKey = Object.fromEntries(
    series.map((item) => [
      item.key,
      {
        totalTokens: item.totalTokens,
        estimatedCostUsd: item.estimatedCostUsd,
        totalSeconds: item.totalSeconds,
      },
    ]),
  );

  return {
    series,
    points: [
      {
        label: "2026-12-03",
        start: "2026-12-03T00:00:00.000Z",
        totalTokens: series.reduce((sum, item) => sum + item.totalTokens, 0),
        estimatedCostUsd: series.reduce(
          (sum, item) => sum + item.estimatedCostUsd,
          0,
        ),
        totalSeconds: series.reduce((sum, item) => sum + item.totalSeconds, 0),
        byKey,
      },
    ],
  };
}

describe("buildDimensionTrendChartModel", () => {
  it("uses dot-safe synthetic dataKeys and groups items past top 6 into Others", () => {
    const model = buildDimensionTrendChartModel(
      makeTrendData(9),
      "tokens",
      "Others",
    );

    expect(model.series).toHaveLength(7);
    expect(model.series.slice(0, 6).map((item) => item.dataKey)).toEqual([
      "s_0",
      "s_1",
      "s_2",
      "s_3",
      "s_4",
      "s_5",
    ]);
    expect(model.series[0]?.key).toBe("deepseek-v4.1-flash-1017");
    expect(model.series[6]).toMatchObject({
      key: OTHERS_KEY,
      dataKey: "s_others",
      label: "Others",
      color: DIMENSION_OTHERS_COLOR,
      total: 3000 + 2000 + 1000,
      isOthers: true,
    });

    const row = model.rows[0];
    expect(row?.s_0).toBe(9000);
    expect(row?.s_others).toBe(6000);
    // 9 active series in a single bucket collapses tooltip breakdown to 7 + Others = 8 rows.
    expect(row?.breakdown).toHaveLength(8);
    expect(row?.breakdown.at(-1)).toMatchObject({
      key: OTHERS_KEY,
      label: "Others",
      value: 2000 + 1000,
    });
  });

  it("re-ranks series by cost when switched to cost metric", () => {
    const model = buildDimensionTrendChartModel(
      makeTrendData(8),
      "cost",
      "Others",
    );

    // Item #8 has the highest cost ($20) even though it had the lowest tokens.
    expect(model.series[0]?.key).toBe("deepseek-v4.8-flash-1017");
    expect(model.series[0]?.total).toBe(20);
    expect(model.rows[0]?.s_0).toBe(20);
  });

  it("returns an empty model when data is missing or has zero metric totals", () => {
    expect(
      buildDimensionTrendChartModel(undefined, "tokens", "Others"),
    ).toEqual({
      series: [],
      rows: [],
      total: 0,
    });

    const zeroCost: DimensionTrendData = {
      series: [
        {
          key: "step-5",
          label: "step-5",
          totalTokens: 1000,
          estimatedCostUsd: 0,
          totalSeconds: 0,
        },
      ],
      points: [
        {
          label: "2026-12-03",
          start: "2026-12-03T00:00:00.000Z",
          totalTokens: 1000,
          estimatedCostUsd: 0,
          totalSeconds: 0,
          byKey: {
            "step-5": {
              totalTokens: 1000,
              estimatedCostUsd: 0,
              totalSeconds: 0,
            },
          },
        },
      ],
    };

    expect(buildDimensionTrendChartModel(zeroCost, "cost", "Others")).toEqual({
      series: [],
      rows: [],
      total: 0,
    });
  });
});
