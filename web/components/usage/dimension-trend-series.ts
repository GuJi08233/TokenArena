import type {
  DimensionTrendData,
  DimensionTrendValue,
} from "@/lib/usage/types";
import {
  DIMENSION_OTHERS_COLOR,
  getDimensionSeriesColor,
  MAX_COLORED_DIMENSION_SLICES,
  OTHERS_KEY,
} from "./usage-chart-palette";

export type DimensionTrendMetric = "tokens" | "cost" | "time";

export type DimensionTrendSeriesItem = {
  key: string;
  dataKey: string;
  label: string;
  color: string;
  total: number;
  share: number;
  isOthers: boolean;
};

type DimensionTrendTooltipItem = {
  key: string;
  label: string;
  color: string;
  value: number;
  share: number;
};

export type DimensionTrendChartRow = {
  label: string;
  start: string;
  total: number;
  breakdown: DimensionTrendTooltipItem[];
  [seriesDataKey: string]: unknown;
};

export type DimensionTrendChartModel = {
  series: DimensionTrendSeriesItem[];
  rows: DimensionTrendChartRow[];
  total: number;
};

function getDimensionMetricValue(
  value: DimensionTrendValue | undefined,
  metric: DimensionTrendMetric,
): number {
  if (!value) {
    return 0;
  }

  switch (metric) {
    case "cost":
      return value.estimatedCostUsd;
    case "time":
      return value.totalSeconds;
    default:
      return value.totalTokens;
  }
}

export function buildDimensionTrendChartModel(
  data: DimensionTrendData | undefined,
  metric: DimensionTrendMetric,
  othersLabel: string,
): DimensionTrendChartModel {
  if (!data || data.points.length === 0) {
    return { series: [], rows: [], total: 0 };
  }

  const rankedSeries: Array<{
    key: string;
    label: string;
    total: number;
    totalTokens: number;
  }> = [];
  for (const item of data.series) {
    const total = getDimensionMetricValue(item, metric);
    if (total > 0) {
      rankedSeries.push({
        key: item.key,
        label: item.label,
        total,
        totalTokens: item.totalTokens,
      });
    }
  }
  rankedSeries.sort((left, right) => {
    if (right.total !== left.total) {
      return right.total - left.total;
    }
    if (right.totalTokens !== left.totalTokens) {
      return right.totalTokens - left.totalTokens;
    }
    return left.label.localeCompare(right.label);
  });

  const grandTotal = rankedSeries.reduce((sum, item) => sum + item.total, 0);
  if (grandTotal <= 0) {
    return { series: [], rows: [], total: 0 };
  }

  const primary = rankedSeries.slice(0, MAX_COLORED_DIMENSION_SLICES);
  const tail = rankedSeries.slice(MAX_COLORED_DIMENSION_SLICES);

  const series: DimensionTrendSeriesItem[] = primary.map((item, index) => ({
    key: item.key,
    dataKey: `s_${index}`,
    label: item.label,
    color: getDimensionSeriesColor(index, item.key),
    total: item.total,
    share: item.total / grandTotal,
    isOthers: false,
  }));

  const primaryByKey = new Map(series.map((item) => [item.key, item]));

  if (tail.length > 0) {
    const othersTotal = tail.reduce((sum, item) => sum + item.total, 0);
    series.push({
      key: OTHERS_KEY,
      dataKey: "s_others",
      label: othersLabel,
      color: DIMENSION_OTHERS_COLOR,
      total: othersTotal,
      share: othersTotal / grandTotal,
      isOthers: true,
    });
  }

  const labelByKey = new Map(data.series.map((item) => [item.key, item.label]));

  const rows: DimensionTrendChartRow[] = data.points.map((point) => {
    const row: DimensionTrendChartRow = {
      label: point.label,
      start: point.start,
      total: 0,
      breakdown: [],
    };

    for (const item of series) {
      row[item.dataKey] = 0;
    }

    let bucketTotal = 0;
    const rawItems: Array<{
      key: string;
      label: string;
      color: string;
      value: number;
    }> = [];

    for (const [key, metrics] of Object.entries(point.byKey)) {
      const val = getDimensionMetricValue(metrics, metric);
      if (val <= 0) {
        continue;
      }

      bucketTotal += val;
      const primaryItem = primaryByKey.get(key);
      if (primaryItem) {
        row[primaryItem.dataKey] = Number(row[primaryItem.dataKey] ?? 0) + val;
      } else if (tail.length > 0) {
        row.s_others = Number(row.s_others ?? 0) + val;
      }

      rawItems.push({
        key,
        label: labelByKey.get(key) ?? key,
        color: primaryItem?.color ?? DIMENSION_OTHERS_COLOR,
        value: val,
      });
    }

    rawItems.sort((left, right) => right.value - left.value);

    const maxTooltipRows = 8;
    const tooltipItems: DimensionTrendTooltipItem[] = [];
    const shownItems =
      rawItems.length > maxTooltipRows
        ? rawItems.slice(0, maxTooltipRows - 1)
        : rawItems;

    for (const item of shownItems) {
      tooltipItems.push({
        ...item,
        share: bucketTotal > 0 ? item.value / bucketTotal : 0,
      });
    }

    if (rawItems.length > maxTooltipRows) {
      const restTotal = rawItems
        .slice(maxTooltipRows - 1)
        .reduce((sum, item) => sum + item.value, 0);
      tooltipItems.push({
        key: OTHERS_KEY,
        label: othersLabel,
        color: DIMENSION_OTHERS_COLOR,
        value: restTotal,
        share: bucketTotal > 0 ? restTotal / bucketTotal : 0,
      });
    }

    row.total = bucketTotal;
    row.breakdown = tooltipItems;

    return row;
  });

  return { series, rows, total: grandTotal };
}
