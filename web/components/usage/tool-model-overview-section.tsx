"use client";

import { ChevronDown, ChevronUp, Cpu, Wrench } from "lucide-react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Suspense, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useRouter } from "@/i18n/navigation";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
  getCacheHitRate,
} from "@/lib/usage/format";
import type {
  BreakdownRow,
  ModelPricingRow,
  UsageFilterKey,
  UsageFilters,
} from "@/lib/usage/types";
import { cn } from "@/lib/utils";
import type { DimensionDonutSlice } from "./dimension-donut-chart";
import { buildUsageHref, toggleFilterValue } from "./filter-query";
import {
  DIMENSION_OTHERS_COLOR,
  getDimensionSeriesColor,
  MAX_COLORED_DIMENSION_SLICES,
  OTHERS_KEY,
} from "./usage-chart-palette";

const DimensionDonutChart = dynamic(
  () =>
    import("./dimension-donut-chart").then((mod) => mod.DimensionDonutChart),
  {
    ssr: false,
    loading: () => (
      <div className="mx-auto size-[176px] shrink-0 animate-pulse rounded-full bg-muted/50" />
    ),
  },
);

type DistributionMetric = "tokens" | "cost" | "time";
type DistributionDimension = "tools" | "models";

type RankedDistributionRow = BreakdownRow & {
  value: number;
  metricShare: number;
  barRatio: number;
  color: string;
  sliceKey: string;
  cacheHitRate: number | null;
  unpriced: boolean;
};

type DimensionDistributionModel = {
  rows: RankedDistributionRow[];
  slices: DimensionDonutSlice[];
  totalValue: number;
  top3Share: number;
  totalSessions: number;
  overallCacheHitRate: number | null;
  othersCount: number;
  othersValue: number;
  othersShare: number;
};

const INITIAL_VISIBLE_ROWS = 6;

const TOOL_METRIC_OPTIONS = [
  { value: "tokens", labelKey: "views.tokens" },
  { value: "cost", labelKey: "views.cost" },
  { value: "time", labelKey: "views.time" },
] as const satisfies Array<{
  value: DistributionMetric;
  labelKey: "views.tokens" | "views.cost" | "views.time";
}>;

const MODEL_METRIC_OPTIONS = [
  { value: "tokens", labelKey: "views.tokens" },
  { value: "cost", labelKey: "views.cost" },
] as const satisfies Array<{
  value: DistributionMetric;
  labelKey: "views.tokens" | "views.cost";
}>;

function getRowMetricValue(
  row: BreakdownRow,
  metric: DistributionMetric,
): number {
  switch (metric) {
    case "cost":
      return row.estimatedCostUsd;
    case "time":
      return row.totalSeconds;
    default:
      return row.totalTokens;
  }
}

export function buildDimensionDistributionModel(input: {
  rows: BreakdownRow[];
  metric: DistributionMetric;
  othersLabel: string;
  unpricedModelKeys?: ReadonlySet<string>;
}): DimensionDistributionModel {
  const sorted = input.rows.toSorted((left, right) => {
    const diff =
      getRowMetricValue(right, input.metric) -
      getRowMetricValue(left, input.metric);
    if (diff !== 0) {
      return diff;
    }
    if (right.totalTokens !== left.totalTokens) {
      return right.totalTokens - left.totalTokens;
    }
    if (right.estimatedCostUsd !== left.estimatedCostUsd) {
      return right.estimatedCostUsd - left.estimatedCostUsd;
    }
    return left.name.localeCompare(right.name);
  });

  const totalValue = sorted.reduce(
    (sum, row) => sum + getRowMetricValue(row, input.metric),
    0,
  );
  const maxValue = sorted.reduce(
    (max, row) => Math.max(max, getRowMetricValue(row, input.metric)),
    0,
  );
  const totalSessions = sorted.reduce((sum, row) => sum + row.sessions, 0);
  const overallCacheHitRate = getCacheHitRate({
    inputTokens: sorted.reduce((sum, row) => sum + row.inputTokens, 0),
    cachedTokens: sorted.reduce((sum, row) => sum + row.cachedTokens, 0),
    cacheCreationTokens: sorted.reduce(
      (sum, row) => sum + row.cacheCreationTokens,
      0,
    ),
  });

  const rankedRows: RankedDistributionRow[] = sorted.map((row, index) => {
    const value = getRowMetricValue(row, input.metric);
    const inOthers = index >= MAX_COLORED_DIMENSION_SLICES;
    return {
      ...row,
      value,
      metricShare: totalValue > 0 ? value / totalValue : 0,
      barRatio: maxValue > 0 ? value / maxValue : 0,
      color: getDimensionSeriesColor(index, row.key),
      sliceKey: inOthers ? OTHERS_KEY : row.key,
      cacheHitRate: getCacheHitRate(row),
      unpriced: Boolean(input.unpricedModelKeys?.has(row.key)),
    };
  });

  const top3Share = rankedRows
    .slice(0, 3)
    .reduce((sum, row) => sum + row.metricShare, 0);

  const primaryPositive = rankedRows
    .slice(0, MAX_COLORED_DIMENSION_SLICES)
    .filter((row) => row.value > 0);
  const tailRows = rankedRows.slice(MAX_COLORED_DIMENSION_SLICES);
  const tailPositive = tailRows.filter((row) => row.value > 0);
  const othersValue = tailPositive.reduce((sum, row) => sum + row.value, 0);
  const othersShare = totalValue > 0 ? othersValue / totalValue : 0;

  const slices: DimensionDonutSlice[] = primaryPositive.map((row) => ({
    key: row.key,
    name: row.name,
    value: row.value,
    share: row.metricShare,
    color: row.color,
    isOthers: false,
  }));

  if (othersValue > 0) {
    slices.push({
      key: OTHERS_KEY,
      name: input.othersLabel,
      value: othersValue,
      share: othersShare,
      color: DIMENSION_OTHERS_COLOR,
      isOthers: true,
    });
  }

  return {
    rows: rankedRows,
    slices,
    totalValue,
    top3Share,
    totalSessions,
    overallCacheHitRate,
    othersCount: tailPositive.length,
    othersValue,
    othersShare,
  };
}

function formatMetricValue(
  value: number,
  metric: DistributionMetric,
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

type DimensionCardProps = {
  dimension: DistributionDimension;
  rows: BreakdownRow[];
  selectedKeys: readonly string[];
  unpricedModelKeys?: ReadonlySet<string>;
  pricedModelsCount?: number;
  defaultMetric?: DistributionMetric;
  onSelectKey: (key: string) => void;
};

function DimensionAnalyticsCard({
  dimension,
  rows,
  selectedKeys,
  unpricedModelKeys,
  pricedModelsCount,
  defaultMetric = "tokens",
  onSelectKey,
}: DimensionCardProps) {
  const locale = useLocale();
  const t = useTranslations("usage.distribution");
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- metric toggle button, initial value from prop
  const [metric, setMetric] = useState<DistributionMetric>(defaultMetric);
  const [expanded, setExpanded] = useState(false);
  const [hoveredRowKey, setHoveredRowKey] = useState<string | null>(null);
  const [hoveredSliceKey, setHoveredSliceKey] = useState<string | null>(null);

  const isTools = dimension === "tools";
  const metricOptions = isTools ? TOOL_METRIC_OPTIONS : MODEL_METRIC_OPTIONS;
  const effectiveMetric: DistributionMetric =
    !isTools && metric === "time" ? "tokens" : metric;
  const othersLabel = t("others");
  const model = useMemo(
    () =>
      buildDimensionDistributionModel({
        rows,
        metric: effectiveMetric,
        othersLabel,
        unpricedModelKeys,
      }),
    [effectiveMetric, othersLabel, rows, unpricedModelKeys],
  );

  const selectedSet = new Set(selectedKeys);
  const hasSelection = selectedSet.size > 0;
  const visibleRows = expanded
    ? model.rows
    : model.rows.slice(0, INITIAL_VISIBLE_ROWS);
  const hasHiddenRows = model.rows.length > INITIAL_VISIBLE_ROWS;
  const topRow = model.rows[0] ?? null;

  const hoveredRow = hoveredRowKey
    ? (model.rows.find((row) => row.key === hoveredRowKey) ?? null)
    : null;
  const hoveredSlice = hoveredSliceKey
    ? (model.slices.find((slice) => slice.key === hoveredSliceKey) ?? null)
    : null;
  const activeSliceKey = hoveredRow ? hoveredRow.sliceKey : hoveredSliceKey;

  const totalMetricLabel =
    effectiveMetric === "cost"
      ? t("estimatedCost")
      : effectiveMetric === "time"
        ? t("totalTime")
        : t("totalTokens");
  const countBadgeLabel = isTools
    ? t("toolsCount", { count: model.rows.length })
    : t("modelsCount", { count: model.rows.length });

  let centerLabel = totalMetricLabel;
  let centerValue = formatMetricValue(
    model.totalValue,
    effectiveMetric,
    locale,
    true,
  );
  let centerSubtext = countBadgeLabel;

  if (hoveredRow) {
    centerLabel = hoveredRow.name;
    centerValue = formatMetricValue(
      hoveredRow.value,
      effectiveMetric,
      locale,
      true,
    );
    centerSubtext = formatPercentage(hoveredRow.metricShare, locale);
  } else if (hoveredSlice) {
    centerLabel = hoveredSlice.isOthers
      ? t("othersCount", { count: model.othersCount })
      : hoveredSlice.name;
    centerValue = formatMetricValue(
      hoveredSlice.value,
      effectiveMetric,
      locale,
      true,
    );
    centerSubtext = formatPercentage(hoveredSlice.share, locale);
  }

  const Icon = isTools ? Wrench : Cpu;
  const isEmptyMetric = model.rows.length > 0 && model.totalValue <= 0;
  const emptyMetricMessage =
    effectiveMetric === "cost"
      ? t("emptyCost")
      : effectiveMetric === "time"
        ? t("emptyTime")
        : isTools
          ? t("emptyTools")
          : t("emptyModels");

  const resolvedPricedModelsCount =
    pricedModelsCount ??
    model.rows.filter((row) => row.estimatedCostUsd > 0).length;

  return (
    <Card className="flex flex-col">
      <CardHeader className="pb-2">
        <div className="flex w-full min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <CardTitle className="truncate text-base font-medium">
              {isTools ? t("toolsTitle") : t("modelsTitle")}
            </CardTitle>
            <Badge
              variant="secondary"
              className="h-5 shrink-0 px-1.5 text-[11px] font-normal tabular-nums"
            >
              {countBadgeLabel}
            </Badge>
            {selectedKeys.length > 0 ? (
              <Badge
                variant="outline"
                className="h-5 shrink-0 border-foreground/25 px-1.5 text-[11px] font-normal tabular-nums"
              >
                {t("filteredBadge", { count: selectedKeys.length })}
              </Badge>
            ) : null}
          </div>

          <div className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border/70 bg-muted/40 p-0.5">
            {metricOptions.map((option) => {
              const isActive = effectiveMetric === option.value;
              return (
                <Button
                  key={option.value}
                  type="button"
                  size="xs"
                  aria-pressed={isActive}
                  variant={isActive ? "secondary" : "ghost"}
                  className={cn(
                    "h-6 rounded-md px-2 text-xs font-medium",
                    isActive
                      ? "bg-background text-foreground shadow-xs hover:bg-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => {
                    setMetric(option.value);
                    setHoveredRowKey(null);
                    setHoveredSliceKey(null);
                  }}
                >
                  {t(option.labelKey)}
                </Button>
              );
            })}
          </div>
        </div>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-4 pt-1">
        {model.rows.length === 0 ? (
          <div className="flex min-h-56 flex-1 items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground">
            {isTools ? t("emptyTools") : t("emptyModels")}
          </div>
        ) : isEmptyMetric ? (
          <div className="flex min-h-56 flex-1 items-center rounded-xl border border-dashed px-4 text-sm text-muted-foreground">
            {emptyMetricMessage}
          </div>
        ) : (
          <>
            <div className="grid items-center gap-4 sm:grid-cols-[176px_minmax(0,1fr)]">
              <DimensionDonutChart
                slices={model.slices}
                activeSliceKey={activeSliceKey}
                selectedKeys={selectedKeys}
                centerLabel={centerLabel}
                centerValue={centerValue}
                centerSubtext={centerSubtext}
                onHoverSlice={setHoveredSliceKey}
                onSelectSlice={onSelectKey}
              />

              <div className="flex min-w-0 flex-col gap-2">
                {topRow ? (
                  <div className="rounded-xl border border-border/60 bg-muted/25 px-3 py-2.5">
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span>{isTools ? t("topTool") : t("topModel")}</span>
                      <span className="font-medium text-foreground tabular-nums">
                        {formatPercentage(topRow.metricShare, locale)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <span
                        className="size-2.5 shrink-0 rounded-xs"
                        style={{ backgroundColor: topRow.color }}
                      />
                      <span
                        title={topRow.name}
                        className="truncate text-sm font-semibold text-foreground"
                      >
                        {topRow.name}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums">
                      <span className="font-medium text-foreground">
                        {formatMetricValue(
                          topRow.value,
                          effectiveMetric,
                          locale,
                        )}
                      </span>
                      {effectiveMetric !== "cost" &&
                      topRow.estimatedCostUsd > 0 ? (
                        <span>
                          · {formatUsdAmount(topRow.estimatedCostUsd, locale)}
                        </span>
                      ) : null}
                      {effectiveMetric !== "tokens" ? (
                        <span>· {formatTokenCount(topRow.totalTokens)}</span>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                <div className="grid grid-cols-2 gap-2">
                  <div className="rounded-lg border border-border/50 bg-muted/15 px-2.5 py-2">
                    <div className="text-[11px] text-muted-foreground">
                      {isTools ? t("activeTools") : t("usedModels")}
                    </div>
                    <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                      {model.rows.length}
                    </div>
                  </div>

                  <div className="rounded-lg border border-border/50 bg-muted/15 px-2.5 py-2">
                    <div className="text-[11px] text-muted-foreground">
                      {t("top3Share")}
                    </div>
                    <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                      {formatPercentage(model.top3Share, locale)}
                    </div>
                  </div>

                  <div className="rounded-lg border border-border/50 bg-muted/15 px-2.5 py-2">
                    <div className="text-[11px] text-muted-foreground">
                      {isTools ? t("totalSessions") : t("pricedModels")}
                    </div>
                    <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                      {isTools
                        ? formatTokenCount(model.totalSessions)
                        : `${resolvedPricedModelsCount}/${model.rows.length}`}
                    </div>
                  </div>

                  <div className="rounded-lg border border-border/50 bg-muted/15 px-2.5 py-2">
                    <div className="text-[11px] text-muted-foreground">
                      {t("cacheHitRate")}
                    </div>
                    <div className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                      {model.overallCacheHitRate != null
                        ? formatPercentage(model.overallCacheHitRate, locale)
                        : "—"}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div className="flex flex-1 flex-col gap-1.5 border-t border-border/60 pt-3">
              <div className="flex items-center justify-between px-1 pb-0.5 text-[11px] text-muted-foreground">
                <span>{t("clickHint")}</span>
              </div>

              <div className="space-y-1">
                {visibleRows.map((row, index) => {
                  const isSelected = selectedSet.has(row.key);
                  const isRowHovered =
                    hoveredRowKey === row.key ||
                    (hoveredSliceKey !== null &&
                      hoveredSliceKey === row.sliceKey);
                  const isDimmed =
                    (hasSelection && !isSelected) ||
                    (activeSliceKey !== null &&
                      row.sliceKey !== activeSliceKey);

                  const cacheCombined =
                    row.cachedTokens + row.cacheCreationTokens;
                  const secondaryParts: Array<{ id: string; text: string }> =
                    [];

                  if (isTools) {
                    if (
                      effectiveMetric !== "cost" &&
                      row.estimatedCostUsd > 0
                    ) {
                      secondaryParts.push({
                        id: "cost",
                        text: formatUsdAmount(row.estimatedCostUsd, locale),
                      });
                    }
                    if (effectiveMetric !== "tokens") {
                      secondaryParts.push({
                        id: "tokens",
                        text: t("tokens", {
                          value: formatTokenCount(row.totalTokens, locale),
                        }),
                      });
                    }
                    if (row.sessions > 0) {
                      secondaryParts.push({
                        id: "sessions",
                        text: t("sessions", {
                          count: formatTokenCount(row.sessions),
                        }),
                      });
                    }
                    if (row.messages > 0) {
                      secondaryParts.push({
                        id: "messages",
                        text: t("messages", {
                          count: formatTokenCount(row.messages),
                        }),
                      });
                    }
                    if (row.activeSeconds > 0) {
                      secondaryParts.push({
                        id: "activeTime",
                        text: t("activeTime", {
                          value: formatDuration(row.activeSeconds),
                        }),
                      });
                    } else if (
                      effectiveMetric !== "time" &&
                      row.totalSeconds > 0
                    ) {
                      secondaryParts.push({
                        id: "totalSpan",
                        text: t("totalSpan", {
                          value: formatDuration(row.totalSeconds),
                        }),
                      });
                    }
                    if (row.cacheHitRate != null) {
                      secondaryParts.push({
                        id: "cacheHit",
                        text: t("cacheHitInline", {
                          rate: formatPercentage(row.cacheHitRate, locale),
                        }),
                      });
                    }
                  } else {
                    if (effectiveMetric !== "cost" && !row.unpriced) {
                      secondaryParts.push({
                        id: "cost",
                        text: formatUsdAmount(row.estimatedCostUsd, locale),
                      });
                    }
                    if (effectiveMetric !== "tokens") {
                      secondaryParts.push({
                        id: "tokens",
                        text: t("tokens", {
                          value: formatTokenCount(row.totalTokens, locale),
                        }),
                      });
                    }
                    if (row.inputTokens > 0) {
                      secondaryParts.push({
                        id: "input",
                        text: t("input", {
                          value: formatTokenCount(row.inputTokens),
                        }),
                      });
                    }
                    if (row.outputTokens > 0) {
                      secondaryParts.push({
                        id: "output",
                        text: t("output", {
                          value: formatTokenCount(row.outputTokens),
                        }),
                      });
                    }
                    if (row.reasoningTokens > 0) {
                      secondaryParts.push({
                        id: "reasoning",
                        text: t("reasoning", {
                          value: formatTokenCount(row.reasoningTokens),
                        }),
                      });
                    }
                    if (cacheCombined > 0) {
                      secondaryParts.push({
                        id: "cache",
                        text:
                          row.cacheHitRate != null
                            ? t("cacheWithHitRate", {
                                value: formatTokenCount(cacheCombined),
                                rate: formatPercentage(
                                  row.cacheHitRate,
                                  locale,
                                ),
                              })
                            : t("cache", {
                                value: formatTokenCount(cacheCombined),
                              }),
                      });
                    }
                  }

                  return (
                    <button
                      key={row.key}
                      type="button"
                      aria-pressed={isSelected}
                      onMouseEnter={() => setHoveredRowKey(row.key)}
                      onMouseLeave={() => setHoveredRowKey(null)}
                      onFocus={() => setHoveredRowKey(row.key)}
                      onBlur={() => setHoveredRowKey(null)}
                      onClick={() => onSelectKey(row.key)}
                      className={cn(
                        "group flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-all",
                        isSelected
                          ? "bg-muted/50 ring-1 ring-foreground/25"
                          : isRowHovered
                            ? "bg-muted/45"
                            : "hover:bg-muted/40",
                        isDimmed && "opacity-45",
                      )}
                    >
                      <div className="flex w-full min-w-0 items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="size-2.5 shrink-0 rounded-xs"
                            style={{ backgroundColor: row.color }}
                          />
                          <span className="w-4 shrink-0 text-[11px] text-muted-foreground/70 tabular-nums">
                            {index + 1}
                          </span>
                          <span
                            title={row.name}
                            className="truncate text-xs font-medium text-foreground sm:text-[13px]"
                          >
                            {row.name}
                          </span>
                          {!isTools && row.unpriced ? (
                            <Badge
                              variant="outline"
                              className="h-4 shrink-0 border-border/70 px-1 text-[10px] font-normal text-muted-foreground"
                            >
                              {t("unpriced")}
                            </Badge>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-2 tabular-nums">
                          <span className="text-xs font-semibold text-foreground sm:text-[13px]">
                            {formatMetricValue(
                              row.value,
                              effectiveMetric,
                              locale,
                            )}
                          </span>
                          <span className="w-12 text-right text-xs text-muted-foreground">
                            {formatPercentage(row.metricShare, locale)}
                          </span>
                        </div>
                      </div>

                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/75">
                        <div
                          className="h-full rounded-full transition-[width] duration-200"
                          style={{
                            width: `${row.value > 0 ? Math.max(row.barRatio * 100, 2) : 0}%`,
                            backgroundColor: row.color,
                          }}
                        />
                      </div>

                      {secondaryParts.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground tabular-nums">
                          {secondaryParts.map((part, partIndex) => (
                            <span
                              key={part.id}
                              className="inline-flex items-center gap-2"
                            >
                              {partIndex > 0 ? (
                                <span
                                  aria-hidden="true"
                                  className="text-border"
                                >
                                  ·
                                </span>
                              ) : null}
                              <span>{part.text}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {hasHiddenRows ? (
                <div className="pt-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 w-full justify-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"
                    onClick={() => setExpanded((current) => !current)}
                  >
                    {expanded ? (
                      <>
                        <ChevronUp className="size-3.5" />
                        <span>{t("showLess")}</span>
                      </>
                    ) : (
                      <>
                        <ChevronDown className="size-3.5" />
                        <span>
                          {t("showAll", { count: model.rows.length })}
                        </span>
                      </>
                    )}
                  </Button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

type ToolModelOverviewSectionProps = {
  tools: BreakdownRow[];
  models: BreakdownRow[];
  modelPricingRows?: ModelPricingRow[];
  activeFilters?: UsageFilters;
  basePath?: string;
  defaultToolMetric?: DistributionMetric;
  defaultModelMetric?: DistributionMetric;
};

function ToolModelOverviewSectionInner({
  tools,
  models,
  modelPricingRows,
  activeFilters,
  basePath = "/usage",
  defaultToolMetric = "tokens",
  defaultModelMetric = "tokens",
}: ToolModelOverviewSectionProps) {
  const { replace } = useRouter();
  const searchParams = useSearchParams();

  const unpricedModelKeys = new Set<string>();
  let pricedModelsCount: number | undefined;
  if (modelPricingRows && modelPricingRows.length > 0) {
    let priced = 0;
    for (const row of modelPricingRows) {
      if (row.estimatedCostUsd == null) {
        unpricedModelKeys.add(row.rawModel);
      } else {
        priced += 1;
      }
    }
    pricedModelsCount = priced;
  }

  const handleToggleFilter = (filterKey: UsageFilterKey, value: string) => {
    const nextValue = toggleFilterValue(activeFilters?.[filterKey], value);
    replace(
      buildUsageHref(
        searchParams.toString(),
        { [filterKey]: nextValue },
        basePath,
      ),
    );
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <DimensionAnalyticsCard
        dimension="tools"
        rows={tools}
        selectedKeys={activeFilters?.source ?? []}
        defaultMetric={defaultToolMetric}
        onSelectKey={(key) => handleToggleFilter("source", key)}
      />
      <DimensionAnalyticsCard
        dimension="models"
        rows={models}
        selectedKeys={activeFilters?.model ?? []}
        unpricedModelKeys={unpricedModelKeys}
        pricedModelsCount={pricedModelsCount}
        defaultMetric={defaultModelMetric}
        onSelectKey={(key) => handleToggleFilter("model", key)}
      />
    </div>
  );
}

export function ToolModelOverviewSection(props: ToolModelOverviewSectionProps) {
  return (
    <Suspense fallback={null}>
      <ToolModelOverviewSectionInner {...props} />
    </Suspense>
  );
}
