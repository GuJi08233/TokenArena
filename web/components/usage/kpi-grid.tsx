import { getTranslations } from "next-intl/server";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { formatPercentage, getCacheHitRate } from "@/lib/usage/format";
import {
  formatKpiDelta,
  formatKpiMetricValue,
  type KpiMetricKind,
} from "@/lib/usage/kpi-format";
import type {
  ModelPricingRow,
  UsageOverviewMetrics,
  UsagePricingSummary,
} from "@/lib/usage/types";
import { cn } from "@/lib/utils";
import { AnimatedKpiDelta, AnimatedKpiValue } from "./kpi-animated-metric";
import { MetricDefinitionPopover } from "./metric-definition-popover";
import { PricingMatchDialog } from "./pricing-match-dialog";

type KpiGridProps = {
  overview: UsageOverviewMetrics;
  pricingSummary?: UsagePricingSummary;
  modelPricingRows?: ModelPricingRow[];
  locale?: string;
};

type DeltaTone = "positive" | "negative" | "neutral";

type MetricSnapshot = {
  current: number;
  previous: number;
  delta: number;
};

function getDeltaTone(value: number): DeltaTone {
  if (value > 0) {
    return "positive";
  }

  if (value < 0) {
    return "negative";
  }

  return "neutral";
}

function getDeltaToneClasses(tone: DeltaTone) {
  switch (tone) {
    case "positive":
      return "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
    case "negative":
      return "bg-rose-500/10 text-rose-700 dark:text-rose-400";
    default:
      return "bg-muted text-muted-foreground";
  }
}

function DeltaBadge({
  metric,
  kind,
  title,
}: {
  metric: MetricSnapshot;
  kind: KpiMetricKind;
  title: string;
}) {
  const deltaTone = getDeltaTone(metric.delta);

  return (
    <>
      <span className="sr-only">{title}</span>
      <span
        data-delta-tone={deltaTone}
        title={title}
        className={cn(
          "inline-flex shrink-0 items-center rounded-md px-1.5 py-0.5 text-[0.65rem] leading-none font-medium tabular-nums",
          getDeltaToneClasses(deltaTone),
        )}
      >
        <AnimatedKpiDelta delta={metric.delta} kind={kind} />
      </span>
    </>
  );
}

const EMPTY_MODEL_PRICING_ROWS: ModelPricingRow[] = [];

export async function KpiGrid({
  overview,
  pricingSummary,
  modelPricingRows = EMPTY_MODEL_PRICING_ROWS,
  locale = "en",
}: KpiGridProps) {
  const t = await getTranslations("usage.kpis");

  const costMetric: MetricSnapshot = {
    current: pricingSummary?.currentUsd ?? 0,
    previous: pricingSummary?.previousUsd ?? 0,
    delta: pricingSummary?.deltaUsd ?? 0,
  };
  const costDeltaTitle = t("deltaVsPrevious", {
    delta: formatKpiDelta(costMetric.delta, "currency"),
    previous: formatKpiMetricValue(costMetric.previous, "currency"),
  });

  const tokensMetric = overview.totalTokens;
  const tokensDeltaTitle = t("deltaVsPrevious", {
    delta: formatKpiDelta(tokensMetric.delta, "tokens"),
    previous: formatKpiMetricValue(tokensMetric.previous, "tokens"),
  });
  const outputCombined =
    overview.outputTokens.current + overview.reasoningTokens.current;
  const cacheCombined =
    overview.cachedTokens.current + overview.cacheCreationTokens.current;
  const cacheHitRate = getCacheHitRate({
    inputTokens: overview.inputTokens.current,
    cachedTokens: overview.cachedTokens.current,
    cacheCreationTokens: overview.cacheCreationTokens.current,
  });
  const tokenRows = [
    {
      label: t("inputTokens"),
      value: formatKpiMetricValue(overview.inputTokens.current, "tokens"),
    },
    {
      label: t("outputTokens"),
      value: formatKpiMetricValue(overview.outputTokens.current, "tokens"),
    },
    ...(overview.reasoningTokens.current > 0
      ? [
          {
            label: t("reasoningTokens"),
            value: formatKpiMetricValue(
              overview.reasoningTokens.current,
              "tokens",
            ),
          },
        ]
      : []),
    {
      label: t("cachedTokens"),
      value: formatKpiMetricValue(overview.cachedTokens.current, "tokens"),
    },
    ...(overview.cacheCreationTokens.current > 0
      ? [
          {
            label: t("cacheCreationTokens"),
            value: formatKpiMetricValue(
              overview.cacheCreationTokens.current,
              "tokens",
            ),
          },
        ]
      : []),
    ...(cacheHitRate !== null
      ? [
          {
            label: t("cacheHitRate"),
            value: formatPercentage(cacheHitRate, locale),
          },
        ]
      : []),
  ];

  const activeTimeMetric = overview.activeSeconds;
  const activeTimeDeltaTitle = t("deltaVsPrevious", {
    delta: formatKpiDelta(activeTimeMetric.delta, "duration"),
    previous: formatKpiMetricValue(activeTimeMetric.previous, "duration"),
  });

  const sessionsMetric = overview.sessions;
  const sessionsDeltaTitle = t("deltaVsPrevious", {
    delta: formatKpiDelta(sessionsMetric.delta, "count"),
    previous: formatKpiMetricValue(sessionsMetric.previous, "count"),
  });

  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <Card size="sm">
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <CardTitle>{t("estimatedCost")}</CardTitle>
              <PricingMatchDialog rows={modelPricingRows} />
            </div>
            <DeltaBadge
              metric={costMetric}
              kind="currency"
              title={costDeltaTitle}
            />
          </div>
        </CardHeader>
        <CardContent className="space-y-1">
          <div className="text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedKpiValue kind="currency" to={costMetric.current} />
          </div>
          {pricingSummary && pricingSummary.totalModels > 0 ? (
            <p className="text-xs text-muted-foreground tabular-nums">
              {t("pricedModelsSummary", {
                priced: pricingSummary.pricedModels,
                total: pricingSummary.totalModels,
              })}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <CardTitle>{t("totalTokens")}</CardTitle>
              <MetricDefinitionPopover
                ariaLabel={t("tokenCompositionOpen")}
                title={t("tokenCompositionTitle")}
                paragraphs={
                  cacheHitRate !== null ? [t("cacheHitRateFormula")] : undefined
                }
                rows={tokenRows}
                icon="info"
              />
            </div>
            <DeltaBadge
              metric={tokensMetric}
              kind="tokens"
              title={tokensDeltaTitle}
            />
          </div>
        </CardHeader>
        <CardContent className="space-y-1">
          <div className="text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedKpiValue kind="tokens" to={tokensMetric.current} />
          </div>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
            <span className="whitespace-nowrap">
              {t("inlineInput", {
                value: formatKpiMetricValue(
                  overview.inputTokens.current,
                  "tokens",
                ),
              })}
            </span>
            <span className="whitespace-nowrap">
              {t("inlineOutput", {
                value: formatKpiMetricValue(outputCombined, "tokens"),
              })}
            </span>
            <span className="whitespace-nowrap">
              {cacheHitRate !== null
                ? t("inlineCacheWithHitRate", {
                    value: formatKpiMetricValue(cacheCombined, "tokens"),
                    hitRate: formatPercentage(cacheHitRate, locale),
                  })
                : t("inlineCache", {
                    value: formatKpiMetricValue(cacheCombined, "tokens"),
                  })}
            </span>
          </div>
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <CardTitle>{t("activeTime")}</CardTitle>
              <MetricDefinitionPopover
                ariaLabel={t("definitions.activeTime.open")}
                title={t("definitions.activeTime.title")}
                paragraphs={[
                  t("definitions.activeTime.summary"),
                  t("definitions.activeTime.details"),
                ]}
              />
            </div>
            <DeltaBadge
              metric={activeTimeMetric}
              kind="duration"
              title={activeTimeDeltaTitle}
            />
          </div>
        </CardHeader>
        <CardContent className="space-y-1">
          <div className="text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedKpiValue kind="duration" to={activeTimeMetric.current} />
          </div>
          <div className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            <span className="truncate">
              {t("totalTimeInline", {
                value: formatKpiMetricValue(
                  overview.totalSeconds.current,
                  "duration",
                ),
              })}
            </span>
            <MetricDefinitionPopover
              ariaLabel={t("definitions.totalTime.open")}
              title={t("definitions.totalTime.title")}
              paragraphs={[
                t("definitions.totalTime.summary"),
                t("definitions.totalTime.details"),
              ]}
            />
          </div>
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle>{t("sessions")}</CardTitle>
            <DeltaBadge
              metric={sessionsMetric}
              kind="count"
              title={sessionsDeltaTitle}
            />
          </div>
        </CardHeader>
        <CardContent className="space-y-1">
          <div className="text-2xl font-semibold tracking-tight tabular-nums">
            <AnimatedKpiValue kind="count" to={sessionsMetric.current} />
          </div>
          <p className="truncate text-xs text-muted-foreground tabular-nums">
            {t("messagesInline", {
              total: formatKpiMetricValue(overview.messages.current, "count"),
              user: formatKpiMetricValue(
                overview.userMessages.current,
                "count",
              ),
            })}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
