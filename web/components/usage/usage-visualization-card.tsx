"use client";

import {
  Activity,
  Calendar,
  CalendarRange,
  ChartColumn,
  ChartSpline,
  Cpu,
  Wrench,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useLocale, useTranslations } from "next-intl";
import { Fragment, useMemo, useState } from "react";

import { ProfileHeatmap } from "@/components/social/profile-heatmap";
import { ProfileHeatmapMarkdownButton } from "@/components/social/profile-heatmap-markdown-button";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { useLocalStorageFlag } from "@/hooks/use-local-storage-flag";
import type { ProfileHeatmapDay } from "@/lib/social/queries";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
  getCacheHitRate,
} from "@/lib/usage/format";
import type {
  DimensionTrendData,
  HourlyActivityHeatmapCell,
  HourlyActivityHeatmapMetric,
  TokenTrendPoint,
} from "@/lib/usage/types";
import { cn } from "@/lib/utils";
import {
  buildDimensionTrendChartModel,
  type DimensionTrendMetric,
  type DimensionTrendSeriesItem,
} from "./dimension-trend-series";
import { TOKEN_TREND_SERIES } from "./token-trend-series";
import {
  hitRateAxisFloor,
  TREND_CHART_CURVE_STORAGE_KEY,
  type TrendChartType,
  type TrendMetricView,
} from "./trend-chart-utils";

type VisualizationMode =
  | "trend"
  | "toolTrend"
  | "modelTrend"
  | "heatmap"
  | "yearly";
type VisualizationMetricView = "tokens" | "cost" | "time" | "hitRate";

type YearlyHeatmapProps = {
  locale: string;
  days: ProfileHeatmapDay[];
  lessLabel: string;
  moreLabel: string;
  markdown?: string | null;
};

type UsageVisualizationCardProps = {
  trendData: TokenTrendPoint[];
  toolTrend?: DimensionTrendData;
  modelTrend?: DimensionTrendData;
  heatmapData: HourlyActivityHeatmapCell[];
  yearlyHeatmap?: YearlyHeatmapProps;
  defaultMode?: VisualizationMode;
  defaultMetricView?: VisualizationMetricView;
  defaultChartType?: TrendChartType;
};

const METRIC_OPTIONS = [
  { value: "tokens", labelKey: "views.tokens" },
  { value: "cost", labelKey: "views.cost" },
  { value: "time", labelKey: "views.totalTime" },
  { value: "hitRate", labelKey: "views.hitRate" },
] as const satisfies Array<{
  value: VisualizationMetricView;
  labelKey: "views.tokens" | "views.cost" | "views.totalTime" | "views.hitRate";
}>;

const CHART_TYPE_OPTIONS = [
  { value: "bar", labelKey: "chartTypes.bar", icon: ChartColumn },
  { value: "area", labelKey: "chartTypes.area", icon: ChartSpline },
] as const satisfies Array<{
  value: TrendChartType;
  labelKey: "chartTypes.bar" | "chartTypes.area";
  icon: typeof ChartColumn;
}>;

const VISUALIZATION_PANEL_HEIGHT_CLASS = "h-[21rem]";

const UsageVisualizationChart = dynamic(
  () =>
    import("./usage-visualization-chart").then(
      (mod) => mod.UsageVisualizationChart,
    ),
  {
    ssr: false,
    loading: () => (
      <div className="h-[21rem] w-full animate-pulse rounded-xl bg-muted/50" />
    ),
  },
);

const DimensionTrendChart = dynamic(
  () =>
    import("./dimension-trend-chart").then((mod) => mod.DimensionTrendChart),
  {
    ssr: false,
    loading: () => (
      <div className="h-[21rem] w-full animate-pulse rounded-xl bg-muted/50" />
    ),
  },
);

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const HOURS = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21,
  22, 23,
] as const;

// Levels mix the metric colour into the empty-cell colour, so "no activity"
// stays the end of the ramp in both themes and every step is evenly spaced.
const HEATMAP_LEVEL_MIXES = [20, 40, 60, 80, 100] as const;
const HEATMAP_METRIC_COLORS = {
  totalTokens: "var(--chart-1)",
  estimatedCostUsd: "var(--chart-2)",
  activeSeconds: "var(--chart-3)",
} as const satisfies Record<
  Extract<
    HourlyActivityHeatmapMetric,
    "totalTokens" | "estimatedCostUsd" | "activeSeconds"
  >,
  string
>;

const HEATMAP_EMPTY_COLOR =
  "color-mix(in oklab, var(--muted) 82%, var(--background))";

const EMPTY_CELL_STYLE = {
  backgroundColor: HEATMAP_EMPTY_COLOR,
} as const;

function getHeatmapMetric(
  metricView: VisualizationMetricView,
): Extract<
  HourlyActivityHeatmapMetric,
  "totalTokens" | "estimatedCostUsd" | "activeSeconds"
> {
  if (metricView === "cost") {
    return "estimatedCostUsd";
  }

  if (metricView === "time") {
    return "activeSeconds";
  }

  return "totalTokens";
}

function getTrendMetricView(
  metricView: VisualizationMetricView,
): TrendMetricView {
  if (metricView === "time") {
    return "totalTime";
  }
  return metricView;
}

function formatHeatmapMetricValue(
  value: number,
  metric: Extract<
    HourlyActivityHeatmapMetric,
    "totalTokens" | "estimatedCostUsd" | "activeSeconds"
  >,
  locale: string,
) {
  if (metric === "estimatedCostUsd") {
    return formatUsdAmount(value, locale);
  }

  if (metric === "activeSeconds") {
    return formatDuration(value);
  }

  return formatTokenCount(value, locale);
}

function getSortedHeatmapValues(
  data: HourlyActivityHeatmapCell[],
  metric: Extract<
    HourlyActivityHeatmapMetric,
    "totalTokens" | "estimatedCostUsd" | "activeSeconds"
  >,
) {
  const nonZeroValues = data.reduce<number[]>((acc, cell) => {
    const currentValue = cell[metric];
    if (currentValue > 0) {
      acc.push(currentValue);
    }
    return acc;
  }, []);
  nonZeroValues.sort((left, right) => left - right);
  return nonZeroValues;
}

function getHeatmapLevel(value: number, nonZeroValues: readonly number[]) {
  if (value <= 0 || nonZeroValues.length === 0) {
    return null;
  }

  let rank = 0;
  for (const currentValue of nonZeroValues) {
    if (currentValue <= value) {
      rank += 1;
      continue;
    }

    break;
  }

  if (nonZeroValues.length === 1) {
    return HEATMAP_LEVEL_MIXES.length - 1;
  }

  const percentile = (rank - 1) / (nonZeroValues.length - 1);
  const boostedPercentile = percentile ** 0.78;

  return Math.min(
    HEATMAP_LEVEL_MIXES.length - 1,
    Math.max(
      0,
      Math.round(boostedPercentile * (HEATMAP_LEVEL_MIXES.length - 1)),
    ),
  );
}

function getHeatmapStyle(
  level: number | null,
  metric: Extract<
    HourlyActivityHeatmapMetric,
    "totalTokens" | "estimatedCostUsd" | "activeSeconds"
  >,
) {
  if (level === null) {
    return EMPTY_CELL_STYLE;
  }

  const mix = HEATMAP_LEVEL_MIXES[level];
  const accentColor = HEATMAP_METRIC_COLORS[metric];

  return {
    backgroundColor: `color-mix(in oklab, ${accentColor} ${mix}%, ${HEATMAP_EMPTY_COLOR})`,
    boxShadow:
      "inset 0 1px 0 color-mix(in oklab, var(--background) 80%, transparent)",
  };
}

function buildHeatmapTooltipLabel(input: {
  cell: HourlyActivityHeatmapCell;
  metric: Extract<
    HourlyActivityHeatmapMetric,
    "totalTokens" | "estimatedCostUsd" | "activeSeconds"
  >;
  locale: string;
  tHeatmap: (key: string, values?: Record<string, number | string>) => string;
}) {
  const weekdayLabel = input.tHeatmap(
    `weekdays.${WEEKDAY_KEYS[input.cell.weekday]}`,
  );
  const hourLabel = `${String(input.cell.hour).padStart(2, "0")}:00`;
  const metricLabel = input.tHeatmap(`metrics.${input.metric}`);
  const metricValue = formatHeatmapMetricValue(
    input.cell[input.metric],
    input.metric,
    input.locale,
  );
  const sessionsLabel =
    input.cell.sessions > 0
      ? ` · ${input.tHeatmap("sessions", { count: input.cell.sessions })}`
      : "";

  return `${weekdayLabel} ${hourLabel} · ${metricLabel} ${metricValue}${sessionsLabel}`;
}

function TrendLegend({
  metricView,
  hitRateFloorPct,
  className,
}: {
  metricView: VisualizationMetricView;
  hitRateFloorPct?: number;
  className?: string;
}) {
  const tTrend = useTranslations("usage.trend");

  if (metricView === "tokens") {
    return (
      <div
        className={cn(
          "flex min-h-6 flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground",
          className,
        )}
      >
        {TOKEN_TREND_SERIES.map((series) => (
          <div key={series.dataKey} className="flex items-center gap-1.5">
            <span
              className="size-2.5 rounded-xs"
              style={{ backgroundColor: series.color }}
            />
            <span>{tTrend(series.labelKey)}</span>
          </div>
        ))}
      </div>
    );
  }

  if (metricView === "hitRate") {
    return (
      <div
        className={cn(
          "flex min-h-6 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground",
          className,
        )}
      >
        <div className="flex items-center gap-1.5">
          <span
            className="size-2.5 rounded-xs"
            style={{ backgroundColor: "var(--chart-1)" }}
          />
          <span>{tTrend("cacheHitRate")}</span>
        </div>
        {hitRateFloorPct != null ? (
          <span className="tabular-nums text-muted-foreground/80">
            {tTrend("hitRateBaseline", { floor: hitRateFloorPct })}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex min-h-6 items-center gap-1.5 text-xs text-muted-foreground",
        className,
      )}
    >
      <span
        className="size-2.5 rounded-xs"
        style={{
          backgroundColor:
            metricView === "cost" ? "var(--chart-2)" : "var(--chart-3)",
        }}
      />
      <span>
        {metricView === "cost" ? tTrend("cost") : tTrend("totalTime")}
      </span>
    </div>
  );
}

function formatDimensionLegendValue(
  value: number,
  metric: DimensionTrendMetric,
  locale: string,
) {
  if (metric === "cost") {
    return formatUsdAmount(value, locale, { compact: true });
  }

  if (metric === "time") {
    return formatDuration(value, { compact: true });
  }

  return formatTokenCount(value);
}

function DimensionTrendLegend({
  series,
  metric,
  locale,
  highlightedKey,
  pinnedKey,
  onHover,
  onTogglePin,
}: {
  series: DimensionTrendSeriesItem[];
  metric: DimensionTrendMetric;
  locale: string;
  highlightedKey: string | null;
  pinnedKey: string | null;
  onHover: (key: string | null) => void;
  onTogglePin: (key: string) => void;
}) {
  if (series.length === 0) {
    return null;
  }

  return (
    <div className="flex min-h-6 flex-wrap items-center justify-end gap-1.5 text-xs">
      {series.map((item) => {
        const isPinned = pinnedKey === item.key;
        const isDimmed = highlightedKey !== null && highlightedKey !== item.key;

        return (
          <button
            key={item.key}
            type="button"
            aria-pressed={isPinned}
            onMouseEnter={() => onHover(item.key)}
            onMouseLeave={() => onHover(null)}
            onFocus={() => onHover(item.key)}
            onBlur={() => onHover(null)}
            onClick={() => onTogglePin(item.key)}
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs transition-all",
              isPinned
                ? "border-foreground/30 bg-muted text-foreground"
                : "border-transparent bg-muted/40 text-muted-foreground hover:border-border/70 hover:text-foreground",
              isDimmed && "opacity-45",
            )}
          >
            <span
              className="size-2.5 shrink-0 rounded-xs"
              style={{ backgroundColor: item.color }}
            />
            <span className="max-w-40 truncate font-medium text-foreground">
              {item.label}
            </span>
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {formatDimensionLegendValue(item.total, metric, locale)}
            </span>
            <span className="shrink-0 tabular-nums text-muted-foreground/80">
              {formatPercentage(item.share, locale)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function HourlyHeatmapPanel({
  heatmapData,
  heatmapMetric,
  metricView,
  showEmptyCostState,
  locale,
}: {
  heatmapData: HourlyActivityHeatmapCell[];
  heatmapMetric: Extract<
    HourlyActivityHeatmapMetric,
    "totalTokens" | "estimatedCostUsd" | "activeSeconds"
  >;
  metricView: VisualizationMetricView;
  showEmptyCostState: boolean;
  locale: string;
}) {
  const tHeatmap = useTranslations("usage.hourlyHeatmap");
  const sortedNonZeroValues = useMemo(
    () => getSortedHeatmapValues(heatmapData, heatmapMetric),
    [heatmapData, heatmapMetric],
  );

  return (
    <div
      className={cn(
        "flex flex-col justify-between",
        VISUALIZATION_PANEL_HEIGHT_CLASS,
      )}
    >
      <div className="flex min-h-0 flex-1 items-center">
        <div className="mx-auto w-full max-w-[1000px]">
          <div
            className="grid w-full gap-x-0.5 gap-y-1"
            style={{
              gridTemplateColumns: "3rem repeat(24, minmax(0, 1fr))",
            }}
          >
            {WEEKDAY_KEYS.map((weekdayKey, weekday) => (
              <Fragment key={weekdayKey}>
                <div className="flex items-center pr-2 text-xs font-medium text-muted-foreground">
                  {tHeatmap(`weekdays.${weekdayKey}`)}
                </div>

                {HOURS.map((hour) => {
                  const cell = heatmapData[weekday * 24 + hour];

                  if (!cell) {
                    return (
                      <div
                        key={`${weekdayKey}-${String(hour).padStart(2, "0")}`}
                        aria-hidden="true"
                        className="aspect-square w-full rounded-[6px] ring-1 ring-border/20"
                        style={EMPTY_CELL_STYLE}
                      />
                    );
                  }

                  const level = getHeatmapLevel(
                    cell[heatmapMetric],
                    sortedNonZeroValues,
                  );
                  const tooltipLabel = buildHeatmapTooltipLabel({
                    cell,
                    metric: heatmapMetric,
                    locale,
                    tHeatmap,
                  });

                  return (
                    <div
                      key={`${weekdayKey}-${String(hour).padStart(2, "0")}`}
                      role="img"
                      title={tooltipLabel}
                      aria-label={tooltipLabel}
                      className={cn(
                        "aspect-square w-full rounded-[6px] ring-1 ring-border/20 transition-all duration-150 ease-out",
                        "hover:z-10 hover:-translate-y-0.5 hover:scale-[1.07] hover:ring-foreground/40 hover:shadow-[0_12px_30px_-18px_rgba(0,0,0,0.45)]",
                      )}
                      style={getHeatmapStyle(level, heatmapMetric)}
                    />
                  );
                })}
              </Fragment>
            ))}

            <div aria-hidden="true" />
            {HOURS.map((hour) => (
              <div
                key={hour}
                className="pt-1 text-center text-[10px] leading-none text-muted-foreground"
              >
                {hour % 3 === 0 ? String(hour).padStart(2, "0") : ""}
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-3">
        <div className="text-xs text-muted-foreground">
          {metricView === "time" ? tHeatmap("activeTimeLegend") : null}
        </div>

        <div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-2 text-xs text-muted-foreground">
          <span>{tHeatmap("less")}</span>
          {HEATMAP_LEVEL_MIXES.map((_, level) => (
            <span
              key={`legend-${HEATMAP_LEVEL_MIXES[level]}`}
              className="size-3 rounded-[4px] ring-1 ring-border/30"
              style={getHeatmapStyle(level, heatmapMetric)}
            />
          ))}
          <span>{tHeatmap("more")}</span>
        </div>
      </div>

      {showEmptyCostState ? (
        <p className="text-xs text-muted-foreground">{tHeatmap("emptyCost")}</p>
      ) : null}
    </div>
  );
}

export function UsageVisualizationCard({
  trendData,
  toolTrend,
  modelTrend,
  heatmapData,
  yearlyHeatmap,
  defaultMode = "trend",
  defaultMetricView = "tokens",
  defaultChartType = "bar",
}: UsageVisualizationCardProps) {
  const locale = useLocale();
  const tTrend = useTranslations("usage.trend");
  const tHeatmap = useTranslations("usage.hourlyHeatmap");
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- mode toggle button, initial value from prop
  const [mode, setMode] = useState<VisualizationMode>(defaultMode);
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- metricView toggle button, initial value from prop
  const [metricView, setMetricView] =
    useState<VisualizationMetricView>(defaultMetricView);
  const [storedCurve, setStoredCurve] = useLocalStorageFlag(
    TREND_CHART_CURVE_STORAGE_KEY,
  );
  const [chartTypeOverride, setChartTypeOverride] =
    useState<TrendChartType | null>(null);
  const [hoveredSeriesKey, setHoveredSeriesKey] = useState<string | null>(null);
  const [pinnedSeriesKey, setPinnedSeriesKey] = useState<string | null>(null);

  const chartType: TrendChartType =
    chartTypeOverride ?? (storedCurve ? "area" : defaultChartType);

  const handleChartTypeChange = (next: TrendChartType) => {
    setChartTypeOverride(next);
    setStoredCurve(next === "area");
  };

  const effectiveMode: VisualizationMode =
    mode === "yearly" && !yearlyHeatmap
      ? "trend"
      : mode === "toolTrend" && !toolTrend
        ? "trend"
        : mode === "modelTrend" && !modelTrend
          ? "trend"
          : mode;
  const effectiveMetricView: VisualizationMetricView =
    effectiveMode !== "trend" && metricView === "hitRate"
      ? "tokens"
      : effectiveMode === "modelTrend" && metricView === "time"
        ? "tokens"
        : metricView;
  const visibleMetricOptions = METRIC_OPTIONS.filter((option) => {
    if (option.value === "hitRate" && effectiveMode !== "trend") {
      return false;
    }
    if (option.value === "time" && effectiveMode === "modelTrend") {
      return false;
    }
    return true;
  });
  const supportsChartTypeToggle =
    effectiveMode === "trend" ||
    effectiveMode === "toolTrend" ||
    effectiveMode === "modelTrend";

  const trendMetricView = getTrendMetricView(effectiveMetricView);
  const heatmapMetric = getHeatmapMetric(effectiveMetricView);
  const showTrendEmptyCostState =
    effectiveMetricView === "cost" &&
    trendData.every((point) => point.estimatedCostUsd <= 0);
  const hitRates = trendData.map((point) => getCacheHitRate(point));
  const showTrendEmptyHitRateState =
    effectiveMetricView === "hitRate" &&
    hitRates.every((rate) => rate === null);
  const hitRateFloorPct =
    effectiveMetricView === "hitRate" && !showTrendEmptyHitRateState
      ? Math.round(hitRateAxisFloor(hitRates) * 100)
      : undefined;
  const showHeatmapEmptyCostState =
    effectiveMetricView === "cost" &&
    heatmapData.every((cell) => cell.estimatedCostUsd <= 0);

  const activeDimensionData =
    effectiveMode === "toolTrend"
      ? toolTrend
      : effectiveMode === "modelTrend"
        ? modelTrend
        : undefined;
  const dimensionMetric: DimensionTrendMetric =
    effectiveMetricView === "cost" || effectiveMetricView === "time"
      ? effectiveMetricView
      : "tokens";
  const othersLabel = tTrend("others");
  const dimensionModel = useMemo(
    () =>
      activeDimensionData
        ? buildDimensionTrendChartModel(
            activeDimensionData,
            dimensionMetric,
            othersLabel,
          )
        : null,
    [activeDimensionData, dimensionMetric, othersLabel],
  );
  const validSeriesKeys = new Set(
    dimensionModel?.series.map((item) => item.key) ?? [],
  );
  const activePinnedKey =
    pinnedSeriesKey && validSeriesKeys.has(pinnedSeriesKey)
      ? pinnedSeriesKey
      : null;
  const activeHoveredKey =
    hoveredSeriesKey && validSeriesKeys.has(hoveredSeriesKey)
      ? hoveredSeriesKey
      : null;
  const highlightedSeriesKey = activeHoveredKey ?? activePinnedKey;

  const modeOptions = [
    { value: "trend" as const, label: tTrend("title"), icon: Activity },
    ...(toolTrend
      ? [
          {
            value: "toolTrend" as const,
            label: tTrend("toolTitle"),
            icon: Wrench,
          },
        ]
      : []),
    ...(modelTrend
      ? [
          {
            value: "modelTrend" as const,
            label: tTrend("modelTitle"),
            icon: Cpu,
          },
        ]
      : []),
    { value: "heatmap" as const, label: tHeatmap("title"), icon: Calendar },
    ...(yearlyHeatmap
      ? [
          {
            value: "yearly" as const,
            label: tHeatmap("yearlyTitle"),
            icon: CalendarRange,
          },
        ]
      : []),
  ];

  const handleModeChange = (nextMode: VisualizationMode) => {
    setMode(nextMode);
    setHoveredSeriesKey(null);
    setPinnedSeriesKey(null);
  };

  const handleTogglePinSeries = (key: string) => {
    setPinnedSeriesKey((current) => (current === key ? null : key));
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="inline-flex min-w-0 flex-wrap items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 p-0.5">
            {modeOptions.map((option) => {
              const Icon = option.icon;
              const isActive = effectiveMode === option.value;

              return (
                <Button
                  key={option.value}
                  type="button"
                  size="sm"
                  aria-pressed={isActive}
                  variant={isActive ? "secondary" : "ghost"}
                  className={cn(
                    "h-7 max-w-full rounded-md px-2.5 text-xs font-medium",
                    isActive
                      ? "bg-background text-foreground shadow-xs hover:bg-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => handleModeChange(option.value)}
                >
                  <Icon className="size-3.5" />
                  <span className="truncate">{option.label}</span>
                </Button>
              );
            })}
          </div>

          {effectiveMode === "yearly" && yearlyHeatmap ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-muted-foreground">
                {tHeatmap("yearlyNotice")}
              </span>
              {yearlyHeatmap.markdown ? (
                <ProfileHeatmapMarkdownButton
                  markdown={yearlyHeatmap.markdown}
                />
              ) : null}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {supportsChartTypeToggle ? (
                <fieldset
                  aria-label={tTrend("chartTypeLabel")}
                  className="m-0 inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 p-0.5"
                >
                  {CHART_TYPE_OPTIONS.map((option) => {
                    const Icon = option.icon;
                    const isActive = chartType === option.value;
                    return (
                      <Button
                        key={option.value}
                        type="button"
                        size="sm"
                        aria-pressed={isActive}
                        variant={isActive ? "secondary" : "ghost"}
                        className={cn(
                          "h-7 gap-1 rounded-md px-2 text-xs font-medium",
                          isActive
                            ? "bg-background text-foreground shadow-xs hover:bg-background"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        onClick={() => handleChartTypeChange(option.value)}
                      >
                        <Icon className="size-3.5" />
                        <span>{tTrend(option.labelKey)}</span>
                      </Button>
                    );
                  })}
                </fieldset>
              ) : null}

              <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 p-0.5">
                {visibleMetricOptions.map((option) => {
                  const isActive = effectiveMetricView === option.value;
                  return (
                    <Button
                      key={option.value}
                      type="button"
                      size="sm"
                      aria-pressed={isActive}
                      variant={isActive ? "secondary" : "ghost"}
                      className={cn(
                        "h-7 rounded-md px-2.5 text-xs font-medium",
                        isActive
                          ? "bg-background text-foreground shadow-xs hover:bg-background"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                      onClick={() => setMetricView(option.value)}
                    >
                      {tTrend(option.labelKey)}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-3 pt-1">
        {effectiveMode === "trend" ? (
          <>
            {showTrendEmptyCostState ? (
              <div
                className={cn(
                  "flex items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground",
                  VISUALIZATION_PANEL_HEIGHT_CLASS,
                )}
              >
                {tTrend("emptyCost")}
              </div>
            ) : showTrendEmptyHitRateState ? (
              <div
                className={cn(
                  "flex items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground",
                  VISUALIZATION_PANEL_HEIGHT_CLASS,
                )}
              >
                {tTrend("emptyHitRate")}
              </div>
            ) : (
              <div
                className={cn(
                  "w-full min-w-0",
                  VISUALIZATION_PANEL_HEIGHT_CLASS,
                )}
              >
                <UsageVisualizationChart
                  data={trendData}
                  locale={locale}
                  view={trendMetricView}
                  chartType={chartType}
                />
              </div>
            )}
            <TrendLegend
              metricView={effectiveMetricView}
              hitRateFloorPct={hitRateFloorPct}
              className="justify-end"
            />
          </>
        ) : (effectiveMode === "toolTrend" || effectiveMode === "modelTrend") &&
          dimensionModel ? (
          <>
            {dimensionModel.series.length === 0 ? (
              <div
                className={cn(
                  "flex items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground",
                  VISUALIZATION_PANEL_HEIGHT_CLASS,
                )}
              >
                {effectiveMetricView === "cost"
                  ? tTrend("emptyCost")
                  : tTrend("emptySeries")}
              </div>
            ) : (
              <div
                className={cn(
                  "w-full min-w-0",
                  VISUALIZATION_PANEL_HEIGHT_CLASS,
                )}
              >
                <DimensionTrendChart
                  rows={dimensionModel.rows}
                  series={dimensionModel.series}
                  metric={dimensionMetric}
                  locale={locale}
                  highlightedKey={highlightedSeriesKey}
                  chartType={chartType}
                />
              </div>
            )}
            <DimensionTrendLegend
              series={dimensionModel.series}
              metric={dimensionMetric}
              locale={locale}
              highlightedKey={highlightedSeriesKey}
              pinnedKey={activePinnedKey}
              onHover={setHoveredSeriesKey}
              onTogglePin={handleTogglePinSeries}
            />
          </>
        ) : effectiveMode === "yearly" && yearlyHeatmap ? (
          <div className="flex min-h-[14rem] flex-col justify-center py-2">
            <ProfileHeatmap
              locale={yearlyHeatmap.locale}
              days={yearlyHeatmap.days}
              lessLabel={yearlyHeatmap.lessLabel}
              moreLabel={yearlyHeatmap.moreLabel}
            />
          </div>
        ) : (
          <HourlyHeatmapPanel
            heatmapData={heatmapData}
            heatmapMetric={heatmapMetric}
            metricView={effectiveMetricView}
            showEmptyCostState={showHeatmapEmptyCostState}
            locale={locale}
          />
        )}
      </CardContent>
    </Card>
  );
}
