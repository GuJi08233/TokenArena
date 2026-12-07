"use client";

import { Activity, ChartColumn, ChartSpline } from "lucide-react";
import dynamic from "next/dynamic";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useLocalStorageFlag } from "@/hooks/use-local-storage-flag";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
  getCacheHitRate,
} from "@/lib/usage/format";
import type { TokenTrendPoint } from "@/lib/usage/types";
import { TOKEN_TREND_SERIES } from "./token-trend-series";
import {
  TREND_CHART_CURVE_STORAGE_KEY,
  type TrendChartType,
  type TrendMetricView,
} from "./trend-chart-utils";

type TokenTrendCardProps = {
  data: TokenTrendPoint[];
  defaultMetricView?: TrendMetricView;
  defaultChartType?: TrendChartType;
};

const TokenTrendChartInner = dynamic(
  () =>
    import("./token-trend-chart-inner").then((mod) => mod.TokenTrendChartInner),
  {
    ssr: false,
    loading: () => (
      <div className="h-72 w-full animate-pulse rounded-xl bg-muted/50" />
    ),
  },
);

type TokenTrendTooltipContentProps = {
  active?: boolean;
  label?: string | number;
  payload?: ReadonlyArray<{
    payload?: TokenTrendPoint;
  }>;
  view: TrendMetricView;
  locale: string;
};

const TREND_VIEW_OPTIONS = [
  { value: "tokens", labelKey: "views.tokens" },
  { value: "cost", labelKey: "views.cost" },
  { value: "totalTime", labelKey: "views.totalTime" },
  { value: "hitRate", labelKey: "views.hitRate" },
] as const satisfies Array<{
  value: TrendMetricView;
  labelKey: "views.tokens" | "views.cost" | "views.totalTime" | "views.hitRate";
}>;

const TOKEN_TREND_TOOLTIP_STYLES = {
  total: {
    backgroundColor: "var(--foreground)",
  },
  cache: {
    backgroundColor: TOKEN_TREND_SERIES[0].color,
  },
  cacheCreation: {
    backgroundColor: TOKEN_TREND_SERIES[1].color,
  },
  cacheHitRate: {
    backgroundColor: TOKEN_TREND_SERIES[0].color,
  },
  input: {
    backgroundColor: TOKEN_TREND_SERIES[2].color,
  },
  output: {
    backgroundColor: TOKEN_TREND_SERIES[3].color,
  },
  reasoning: {
    backgroundColor: TOKEN_TREND_SERIES[4].color,
  },
  cost: {
    backgroundColor: "var(--chart-2)",
  },
  totalTime: {
    backgroundColor: "var(--chart-3)",
  },
} as const;

type TokenTrendTooltipLabelKey = keyof typeof TOKEN_TREND_TOOLTIP_STYLES;

type TokenTrendTooltipRow = {
  labelKey: TokenTrendTooltipLabelKey;
  kind: "tokens" | "currency" | "duration" | "percentage";
  value: number;
};

function formatTooltipRowValue(
  row: TokenTrendTooltipRow,
  locale: string,
): string {
  switch (row.kind) {
    case "currency":
      return formatUsdAmount(row.value, locale);
    case "duration":
      return formatDuration(row.value);
    case "percentage":
      return formatPercentage(row.value, locale);
    default:
      return formatTokenCount(row.value);
  }
}

function getTooltipRows(
  point: TokenTrendPoint,
  view: TrendMetricView,
): TokenTrendTooltipRow[] {
  const cacheHitRate = getCacheHitRate(point);

  if (view === "cost") {
    return [
      { labelKey: "cost", kind: "currency", value: point.estimatedCostUsd },
      { labelKey: "total", kind: "tokens", value: point.totalTokens },
      { labelKey: "totalTime", kind: "duration", value: point.totalSeconds },
    ];
  }

  if (view === "totalTime") {
    return [
      { labelKey: "totalTime", kind: "duration", value: point.totalSeconds },
      { labelKey: "total", kind: "tokens", value: point.totalTokens },
      { labelKey: "cost", kind: "currency", value: point.estimatedCostUsd },
    ];
  }

  if (view === "hitRate") {
    return [
      ...(cacheHitRate !== null
        ? [
            {
              labelKey: "cacheHitRate" as const,
              kind: "percentage" as const,
              value: cacheHitRate,
            },
          ]
        : []),
      { labelKey: "cache", kind: "tokens", value: point.cachedTokens },
      {
        labelKey: "cacheCreation",
        kind: "tokens",
        value: point.cacheCreationTokens,
      },
      { labelKey: "input", kind: "tokens", value: point.inputTokens },
      { labelKey: "total", kind: "tokens", value: point.totalTokens },
    ];
  }

  return [
    { labelKey: "total", kind: "tokens", value: point.totalTokens },
    { labelKey: "cache", kind: "tokens", value: point.cachedTokens },
    {
      labelKey: "cacheCreation",
      kind: "tokens",
      value: point.cacheCreationTokens,
    },
    ...(cacheHitRate !== null
      ? [
          {
            labelKey: "cacheHitRate" as const,
            kind: "percentage" as const,
            value: cacheHitRate,
          },
        ]
      : []),
    { labelKey: "input", kind: "tokens", value: point.inputTokens },
    { labelKey: "output", kind: "tokens", value: point.outputTokens },
    { labelKey: "reasoning", kind: "tokens", value: point.reasoningTokens },
    { labelKey: "cost", kind: "currency", value: point.estimatedCostUsd },
    { labelKey: "totalTime", kind: "duration", value: point.totalSeconds },
  ];
}

export function TokenTrendTooltipContent({
  active,
  label,
  payload,
  view,
  locale,
}: TokenTrendTooltipContentProps) {
  const t = useTranslations("usage.trend");
  const point = payload?.[0]?.payload;

  if (!active || !point) {
    return null;
  }

  return (
    <div className="min-w-48 rounded-lg border bg-background/95 p-3 shadow-md">
      <div className="mb-3 text-sm font-medium text-foreground">
        {String(label ?? point.label)}
      </div>
      <div className="space-y-1.5">
        {getTooltipRows(point, view).map((row) => (
          <div
            key={row.labelKey}
            className="flex items-center justify-between gap-6 text-sm"
          >
            <div className="flex items-center gap-2">
              <span
                className="size-2 rounded-full"
                style={TOKEN_TREND_TOOLTIP_STYLES[row.labelKey]}
              />
              <span className="text-muted-foreground">{t(row.labelKey)}</span>
            </div>
            <span className="font-medium text-foreground">
              {formatTooltipRowValue(row, locale)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function TokenTrendCard({
  data,
  defaultMetricView = "tokens",
  defaultChartType = "bar",
}: TokenTrendCardProps) {
  const locale = useLocale();
  const t = useTranslations("usage.trend");
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- metricView toggle button, initial value from prop
  const [metricView, setMetricView] =
    useState<TrendMetricView>(defaultMetricView);
  const [storedCurve, setStoredCurve] = useLocalStorageFlag(
    TREND_CHART_CURVE_STORAGE_KEY,
  );
  const [chartTypeOverride, setChartTypeOverride] =
    useState<TrendChartType | null>(null);
  const chartType: TrendChartType =
    chartTypeOverride ?? (storedCurve ? "area" : defaultChartType);

  const handleChartTypeChange = (next: TrendChartType) => {
    setChartTypeOverride(next);
    setStoredCurve(next === "area");
  };

  const hasCostData = data.some((point) => point.estimatedCostUsd > 0);
  const hasHitRateData = data.some((point) => getCacheHitRate(point) !== null);

  return (
    <Card>
      <CardHeader className="flex flex-col gap-4">
        <div className="flex w-full min-w-0 flex-row flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <Activity className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate text-sm font-medium text-foreground">
              {t("title")}
            </span>
          </div>

          <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-4 gap-y-2">
            {metricView === "tokens" ? (
              <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-4 gap-y-2 text-sm text-muted-foreground sm:shrink-0">
                {TOKEN_TREND_SERIES.map((series) => (
                  <div key={series.dataKey} className="flex items-center gap-2">
                    <span
                      className="size-3 rounded-sm"
                      style={{ backgroundColor: series.color }}
                    />
                    <span>{t(series.labelKey)}</span>
                  </div>
                ))}
              </div>
            ) : metricView === "totalTime" ? (
              <div className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
                <span
                  className="size-3 rounded-sm"
                  style={{ backgroundColor: "var(--chart-3)" }}
                />
                <span>{t("totalTime")}</span>
              </div>
            ) : metricView === "hitRate" ? (
              <div className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
                <span
                  className="size-3 rounded-sm"
                  style={{ backgroundColor: "var(--chart-1)" }}
                />
                <span>{t("cacheHitRate")}</span>
              </div>
            ) : (
              <div className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
                <span
                  className="size-3 rounded-sm"
                  style={{ backgroundColor: "var(--chart-2)" }}
                />
                <span>{t("cost")}</span>
              </div>
            )}

            <div className="flex shrink-0 items-center gap-2">
              <div className="inline-flex shrink-0 items-center gap-1">
                {TREND_VIEW_OPTIONS.map((view) => (
                  <Button
                    key={view.value}
                    type="button"
                    size="xs"
                    aria-pressed={metricView === view.value}
                    variant={metricView === view.value ? "secondary" : "ghost"}
                    onClick={() => setMetricView(view.value)}
                  >
                    {t(view.labelKey)}
                  </Button>
                ))}
              </div>

              <fieldset
                aria-label={t("chartTypeLabel")}
                className="m-0 inline-flex shrink-0 items-center gap-0.5 rounded-md border border-border/70 bg-muted/40 p-0.5"
              >
                <Button
                  type="button"
                  size="xs"
                  aria-pressed={chartType === "bar"}
                  variant={chartType === "bar" ? "secondary" : "ghost"}
                  onClick={() => handleChartTypeChange("bar")}
                >
                  <ChartColumn className="size-3.5" />
                  <span>{t("chartTypes.bar")}</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  aria-pressed={chartType === "area"}
                  variant={chartType === "area" ? "secondary" : "ghost"}
                  onClick={() => handleChartTypeChange("area")}
                >
                  <ChartSpline className="size-3.5" />
                  <span>{t("chartTypes.area")}</span>
                </Button>
              </fieldset>
            </div>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        {metricView === "cost" && !hasCostData ? (
          <div className="flex h-72 items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground">
            {t("emptyCost")}
          </div>
        ) : metricView === "hitRate" && !hasHitRateData ? (
          <div className="flex h-72 items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground">
            {t("emptyHitRate")}
          </div>
        ) : (
          <div className="h-72 w-full min-w-0">
            <TokenTrendChartInner
              data={data}
              metricView={metricView}
              chartType={chartType}
              locale={locale}
              t={t}
            />
          </div>
        )}
      </CardContent>
    </Card>
  );
}
