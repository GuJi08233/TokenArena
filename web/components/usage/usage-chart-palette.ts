export const OTHERS_KEY = "__others__";

/**
 * Shared categorical color slots for multi-series tool & model charts
 * (stacked timeline bars, donut slices, and ranked breakdown bars).
 */
const DIMENSION_CHART_COLORS = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
] as const;

export const DIMENSION_OTHERS_COLOR =
  "color-mix(in oklab, var(--muted-foreground) 42%, var(--muted))";

export const MAX_COLORED_DIMENSION_SLICES = 6;

export function getDimensionSeriesColor(index: number, key?: string): string {
  if (key === OTHERS_KEY || index >= MAX_COLORED_DIMENSION_SLICES) {
    return DIMENSION_OTHERS_COLOR;
  }

  return DIMENSION_CHART_COLORS[index % DIMENSION_CHART_COLORS.length];
}
