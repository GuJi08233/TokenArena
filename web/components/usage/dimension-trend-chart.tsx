"use client";

import { useTranslations } from "next-intl";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";
import type {
  DimensionTrendChartRow,
  DimensionTrendMetric,
  DimensionTrendSeriesItem,
} from "./dimension-trend-series";
import type { TrendChartType } from "./trend-chart-utils";

type DimensionTrendChartProps = {
  rows: DimensionTrendChartRow[];
  series: DimensionTrendSeriesItem[];
  metric: DimensionTrendMetric;
  locale: string;
  highlightedKey: string | null;
  chartType?: TrendChartType;
};

const CHART_INITIAL_DIMENSION = {
  width: 1120,
  height: 336,
} as const;

const SQUARE_RADIUS: [number, number, number, number] = [0, 0, 0, 0];
const TOP_RADIUS: [number, number, number, number] = [4, 4, 0, 0];

function formatDimensionValue(
  value: number,
  metric: DimensionTrendMetric,
  locale: string,
  compact = false,
) {
  if (metric === "cost") {
    return formatUsdAmount(value, locale, { compact });
  }

  if (metric === "time") {
    return formatDuration(value, { compact });
  }

  return formatTokenCount(value);
}

type DimensionTrendTooltipProps = {
  active?: boolean;
  label?: string | number;
  payload?: ReadonlyArray<{
    payload?: DimensionTrendChartRow;
  }>;
  metric: DimensionTrendMetric;
  locale: string;
};

export function DimensionTrendTooltipContent({
  active,
  label,
  payload,
  metric,
  locale,
}: DimensionTrendTooltipProps) {
  const tTrend = useTranslations("usage.trend");
  const point = payload?.[0]?.payload;

  if (!active || !point) {
    return null;
  }

  return (
    <div className="min-w-56 max-w-80 rounded-lg border bg-background/95 p-3 shadow-md">
      <div className="mb-2 flex items-center justify-between gap-4 border-b border-border/60 pb-2 text-sm">
        <span className="font-medium text-foreground">
          {String(label ?? point.label)}
        </span>
        <span className="font-semibold text-foreground tabular-nums">
          {formatDimensionValue(point.total, metric, locale)}
        </span>
      </div>

      {point.breakdown.length === 0 ? (
        <div className="text-xs text-muted-foreground">
          {tTrend("emptySeries")}
        </div>
      ) : (
        <div className="space-y-1.5">
          {point.breakdown.map((item) => (
            <div
              key={item.key}
              className="flex items-center justify-between gap-4 text-xs"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: item.color }}
                />
                <span className="truncate text-muted-foreground">
                  {item.label}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2 tabular-nums">
                <span className="font-medium text-foreground">
                  {formatDimensionValue(item.value, metric, locale)}
                </span>
                <span className="w-11 text-right text-muted-foreground">
                  {formatPercentage(item.share, locale)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function DimensionTrendChart({
  rows,
  series,
  metric,
  locale,
  highlightedKey,
  chartType = "bar",
}: DimensionTrendChartProps) {
  return (
    <ResponsiveContainer
      width="100%"
      height="100%"
      initialDimension={CHART_INITIAL_DIMENSION}
    >
      {chartType === "area" ? (
        <AreaChart
          data={rows}
          margin={{ left: 8, right: 8, top: 8, bottom: 8 }}
        >
          <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
          <XAxis dataKey="label" minTickGap={24} tick={{ fontSize: 12 }} />
          <YAxis
            tick={{ fontSize: 12 }}
            tickFormatter={(value) =>
              formatDimensionValue(Number(value), metric, locale, true)
            }
          />
          <Tooltip
            cursor={{
              stroke: "var(--muted-foreground)",
              strokeDasharray: "3 3",
            }}
            content={(props) => (
              <DimensionTrendTooltipContent
                {...props}
                metric={metric}
                locale={locale}
              />
            )}
          />
          {series.map((item) => {
            const isDimmed =
              highlightedKey !== null && highlightedKey !== item.key;

            return (
              <Area
                key={item.key}
                type="monotone"
                dataKey={item.dataKey}
                name={item.label}
                stackId="dimension"
                stroke={item.color}
                strokeWidth={isDimmed ? 1 : 1.75}
                strokeOpacity={isDimmed ? 0.25 : 1}
                fill={item.color}
                fillOpacity={isDimmed ? 0.08 : 0.3}
                dot={rows.length === 1 ? { r: 3 } : false}
                activeDot={{ r: 4 }}
              />
            );
          })}
        </AreaChart>
      ) : (
        <BarChart
          data={rows}
          margin={{ left: 8, right: 8, top: 8, bottom: 8 }}
          barGap={0}
          barCategoryGap="10%"
        >
          <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
          <XAxis dataKey="label" minTickGap={24} tick={{ fontSize: 12 }} />
          <YAxis
            tick={{ fontSize: 12 }}
            tickFormatter={(value) =>
              formatDimensionValue(Number(value), metric, locale, true)
            }
          />
          <Tooltip
            cursor={{ fill: "var(--muted)", opacity: 0.45 }}
            content={(props) => (
              <DimensionTrendTooltipContent
                {...props}
                metric={metric}
                locale={locale}
              />
            )}
          />
          {series.map((item, index) => {
            const isTopSeries = index === series.length - 1;
            const isDimmed =
              highlightedKey !== null && highlightedKey !== item.key;

            return (
              <Bar
                key={item.key}
                dataKey={item.dataKey}
                name={item.label}
                stackId="dimension"
                fill={item.color}
                fillOpacity={isDimmed ? 0.18 : 1}
                radius={isTopSeries ? TOP_RADIUS : SQUARE_RADIUS}
              />
            );
          })}
        </BarChart>
      )}
    </ResponsiveContainer>
  );
}
