"use client";

import { useId, useMemo } from "react";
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
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";
import type { TokenTrendPoint } from "@/lib/usage/types";

import { TokenTrendTooltipContent } from "./token-trend-card";
import { TOKEN_TREND_SERIES } from "./token-trend-series";
import {
  enrichTrendPointsWithHitRate,
  hitRateAxisFloor,
  type TrendChartType,
  type TrendMetricView,
} from "./trend-chart-utils";

const TOKEN_TREND_INITIAL_DIMENSION = {
  width: 720,
  height: 288,
} as const;

function formatTrendMetricValue(
  value: number,
  view: TrendMetricView,
  locale: string,
) {
  if (view === "cost") {
    return formatUsdAmount(value, locale, { compact: true });
  }

  if (view === "totalTime") {
    return formatDuration(value, { compact: true });
  }

  if (view === "hitRate") {
    return `${+((Number(value) || 0) * 100).toFixed(1)}%`;
  }

  return formatTokenCount(value);
}

type TokenTrendChartInnerProps = {
  data: TokenTrendPoint[];
  metricView: TrendMetricView;
  chartType?: TrendChartType;
  locale: string;
  t: (key: string) => string;
};

export function TokenTrendChartInner({
  data,
  metricView,
  chartType = "bar",
  locale,
  t,
}: TokenTrendChartInnerProps) {
  const gradientPrefix = useId().replace(/:/g, "");
  const enrichedData = useMemo(
    () => enrichTrendPointsWithHitRate(data),
    [data],
  );
  const hitFloor = useMemo(
    () => hitRateAxisFloor(enrichedData.map((point) => point.cacheHitRate)),
    [enrichedData],
  );

  const singleColor =
    metricView === "cost"
      ? "var(--chart-2)"
      : metricView === "totalTime"
        ? "var(--chart-3)"
        : "var(--chart-1)";
  const singleDataKey =
    metricView === "cost"
      ? "estimatedCostUsd"
      : metricView === "totalTime"
        ? "totalSeconds"
        : "cacheHitRate";
  const singleName =
    metricView === "cost"
      ? t("cost")
      : metricView === "totalTime"
        ? t("totalTime")
        : t("cacheHitRate");
  const yDomain: [number, number] | undefined =
    metricView === "hitRate" ? [hitFloor, 1] : undefined;

  return (
    <ResponsiveContainer
      width="100%"
      height="100%"
      initialDimension={TOKEN_TREND_INITIAL_DIMENSION}
    >
      {chartType === "area" ? (
        <AreaChart
          data={enrichedData}
          margin={{ left: 8, right: 8, top: 8, bottom: 8 }}
        >
          <defs>
            <linearGradient
              id={`${gradientPrefix}-single`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={singleColor} stopOpacity={0.28} />
              <stop offset="100%" stopColor={singleColor} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
          <XAxis dataKey="label" minTickGap={24} tick={{ fontSize: 12 }} />
          <YAxis
            domain={yDomain}
            tick={{ fontSize: 12 }}
            tickFormatter={(value) =>
              formatTrendMetricValue(Number(value), metricView, locale)
            }
          />
          <Tooltip
            cursor={{
              stroke: "var(--muted-foreground)",
              strokeDasharray: "3 3",
            }}
            content={(props) => (
              <TokenTrendTooltipContent
                {...props}
                view={metricView}
                locale={locale}
              />
            )}
          />
          {metricView === "tokens" ? (
            TOKEN_TREND_SERIES.map((series) => (
              <Area
                key={series.dataKey}
                type="monotone"
                dataKey={series.dataKey}
                name={t(series.labelKey)}
                stackId="tokens"
                stroke={series.color}
                strokeWidth={1.75}
                fill={series.color}
                fillOpacity={0.28}
                dot={enrichedData.length === 1 ? { r: 3 } : false}
                activeDot={{ r: 4 }}
              />
            ))
          ) : (
            <Area
              type="monotone"
              dataKey={singleDataKey}
              name={singleName}
              stroke={singleColor}
              strokeWidth={2}
              fill={`url(#${gradientPrefix}-single)`}
              connectNulls={false}
              dot={enrichedData.length === 1 ? { r: 3 } : false}
              activeDot={{ r: 4 }}
            />
          )}
        </AreaChart>
      ) : (
        <BarChart
          data={enrichedData}
          margin={{ left: 8, right: 8, top: 8, bottom: 8 }}
          barGap={0}
          barCategoryGap="8%"
        >
          <CartesianGrid strokeDasharray="3 3" className="stroke-muted" />
          <XAxis dataKey="label" minTickGap={24} tick={{ fontSize: 12 }} />
          <YAxis
            domain={yDomain}
            tick={{ fontSize: 12 }}
            tickFormatter={(value) =>
              formatTrendMetricValue(Number(value), metricView, locale)
            }
          />
          <Tooltip
            cursor={{ fill: "var(--muted)", opacity: 0.45 }}
            content={(props) => (
              <TokenTrendTooltipContent
                {...props}
                view={metricView}
                locale={locale}
              />
            )}
          />
          {metricView === "tokens" ? (
            TOKEN_TREND_SERIES.map((series) => (
              <Bar
                key={series.dataKey}
                dataKey={series.dataKey}
                name={t(series.labelKey)}
                stackId="tokens"
                fill={series.color}
                radius={series.radius}
              />
            ))
          ) : (
            <Bar
              dataKey={singleDataKey}
              name={singleName}
              fill={singleColor}
              radius={[6, 6, 0, 0]}
            />
          )}
        </BarChart>
      )}
    </ResponsiveContainer>
  );
}
