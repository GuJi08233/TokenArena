import { getCacheHitRate } from "@/lib/usage/format";
import type { TokenTrendPoint } from "@/lib/usage/types";

export type TrendChartType = "bar" | "area";

export type TrendMetricView = "tokens" | "cost" | "totalTime" | "hitRate";

export const TREND_CHART_CURVE_STORAGE_KEY =
  "tokenarena:usage-trend-chart-curve:v1";

export type EnrichedTokenTrendPoint = TokenTrendPoint & {
  cacheHitRate: number | null;
};

/**
 * Compute a dynamic Y-axis lower bound for cache hit rate (0..1), aligned with
 * cc-switch: high hit-rate series (e.g. 90%–99%) are framed from a rounded 5%
 * floor instead of flatlining near 100%, while wide spans fall back to 0.
 */
export function hitRateAxisFloor(rates: ReadonlyArray<number | null>): number {
  const known = rates.filter(
    (rate): rate is number => rate !== null && Number.isFinite(rate),
  );
  if (known.length === 0) {
    return 0;
  }

  const min = Math.min(...known);
  const padded = min - Math.max((1 - min) / 2, 0.02);
  const floor = Math.floor(padded * 20 + 1e-9) / 20;
  return floor < 0.5 ? 0 : floor;
}

export function enrichTrendPointsWithHitRate(
  points: readonly TokenTrendPoint[],
): EnrichedTokenTrendPoint[] {
  return points.map((point) => ({
    ...point,
    cacheHitRate: getCacheHitRate(point),
  }));
}
