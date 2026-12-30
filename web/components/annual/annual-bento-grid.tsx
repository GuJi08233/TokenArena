"use client";

import {
  Award,
  BookOpen,
  Calendar,
  Clock,
  Code2,
  Cpu,
  Flame,
  Share2,
  Sparkles,
  Trophy,
  Wrench,
  Zap,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { AchievementBadge } from "@/components/achievements/achievement-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import type { AnnualCardTheme, AnnualSummaryData } from "@/lib/annual/types";
import type { AppLocale } from "@/lib/i18n";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";
import {
  AnnualHourlyChart,
  AnnualMiniHeatmap,
  AnnualMonthlyChart,
} from "./annual-mini-charts";
import {
  type AnnualThemePalette,
  buildAnnualCardBackground,
  buildAnnualGridOverlayStyle,
  formatTopPercentileValue,
  getAnnualThemePalette,
  resolveAchievementIconKey,
} from "./annual-themes";

export interface AnnualBentoGridProps {
  summary: AnnualSummaryData;
  theme: AnnualCardTheme;
  locale: AppLocale;
  onOpenShareStudio?: () => void;
}

function BentoHeroAndPersona({
  summary,
  palette,
  locale,
  onOpenShareStudio,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  locale: AppLocale;
  onOpenShareStudio?: () => void;
}) {
  const t = useTranslations("annual");

  return (
    <>
      <Card className="border border-border/70 ring-0 md:col-span-8">
        <CardHeader className="border-b border-border/60 pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-sm uppercase tracking-[0.16em]">
              {t("bento.heroTitle")}
            </CardTitle>
            <Badge variant="outline" className="uppercase tracking-wider">
              {summary.year}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="grid grid-cols-2 gap-3 pt-4 sm:grid-cols-4">
          <div className="border border-border/60 bg-muted/30 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.totalTokens")}
            </div>
            <div className="mt-1.5 text-2xl font-bold tracking-tight tabular-nums">
              {formatTokenCount(summary.totals.totalTokens, locale)}
            </div>
          </div>

          <div className="border border-border/60 bg-muted/30 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.estimatedCost")}
            </div>
            <div className="mt-1.5 text-2xl font-bold tracking-tight tabular-nums">
              {summary.totals.estimatedCostUsd !== null
                ? formatUsdAmount(summary.totals.estimatedCostUsd, locale, {
                    compact: true,
                  })
                : t("card.notAvailable")}
            </div>
          </div>

          <div className="border border-border/60 bg-muted/30 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.activeTime")}
            </div>
            <div className="mt-1.5 text-2xl font-bold tracking-tight tabular-nums">
              {formatDuration(summary.totals.totalActiveSeconds, {
                compact: true,
              })}
            </div>
          </div>

          <div className="border border-border/60 bg-muted/30 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.activeDays")}
            </div>
            <div className="mt-1.5 text-2xl font-bold tracking-tight tabular-nums">
              {t("bento.daysUnit", { count: summary.totals.activeDays })}
            </div>
          </div>

          <div className="border border-border/60 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.sessions")}
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {summary.totals.totalSessions.toLocaleString(locale)}
            </div>
          </div>

          <div className="border border-border/60 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.messages")}
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {summary.totals.totalMessages.toLocaleString(locale)}
            </div>
            <div className="text-[11px] text-muted-foreground">
              {t("bento.userMessages", {
                count: summary.totals.totalUserMessages.toLocaleString(locale),
              })}
            </div>
          </div>

          <div className="border border-border/60 p-3">
            <div className="flex items-center gap-1 text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              <Flame className="size-3.5" aria-hidden="true" />
              {t("bento.longestStreak")}
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {t("bento.daysUnit", { count: summary.streaks.longestStreak })}
            </div>
          </div>

          <div className="border border-border/60 p-3">
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.currentStreak")}
            </div>
            <div className="mt-1 text-lg font-semibold tabular-nums">
              {t("bento.daysUnit", { count: summary.streaks.currentStreak })}
            </div>
          </div>
        </CardContent>
      </Card>

      <div
        className="relative flex flex-col justify-between overflow-hidden border p-5 md:col-span-4"
        style={{
          background: buildAnnualCardBackground(palette),
          borderColor: palette.accentBorder,
          color: palette.textPrimary,
        }}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={buildAnnualGridOverlayStyle(palette)}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-1"
          style={{ backgroundColor: palette.accent }}
        />

        <div className="relative space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[11px] uppercase tracking-[0.18em]"
              style={{ color: palette.textMuted }}
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              {t("bento.personaCardTitle")}
            </span>
          </div>

          <span
            className="inline-block border px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-[0.18em]"
            style={{
              backgroundColor: palette.badgeBg,
              borderColor: palette.accentBorder,
              color: palette.badgeText,
            }}
          >
            {t(`personas.${summary.persona}.badge`)}
          </span>

          <h3 className="text-2xl font-semibold tracking-tight">
            {t(`personas.${summary.persona}.title`)}
          </h3>
          <p
            className="text-xs leading-relaxed"
            style={{ color: palette.textSecondary }}
          >
            {t(`personas.${summary.persona}.tagline`)}
          </p>
        </div>

        {onOpenShareStudio ? (
          <div className="relative pt-4">
            <Button
              type="button"
              size="sm"
              onClick={onOpenShareStudio}
              className="w-full justify-center gap-1.5 font-semibold"
              style={{
                backgroundColor: palette.accent,
                color: "#111111",
              }}
            >
              <Share2 className="size-3.5" aria-hidden="true" />
              <span>{t("story.finale.exportCardCta")}</span>
            </Button>
          </div>
        ) : null}
      </div>
    </>
  );
}

function BentoAnatomyAndCharts({
  summary,
  palette,
  locale,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  locale: AppLocale;
}) {
  const t = useTranslations("annual");

  const tokenSum = Math.max(
    summary.totals.inputTokens +
      summary.totals.outputTokens +
      summary.totals.reasoningTokens +
      summary.totals.cachedTokens +
      summary.totals.cacheCreationTokens,
    1,
  );

  const composition = [
    {
      key: "input",
      label: t("story.scale.inputLabel"),
      tokens: summary.totals.inputTokens,
      share: summary.totals.inputTokens / tokenSum,
      color: "var(--chart-1)",
    },
    {
      key: "output",
      label: t("story.scale.outputLabel"),
      tokens: summary.totals.outputTokens,
      share: summary.totals.outputTokens / tokenSum,
      color: "var(--chart-2)",
    },
    {
      key: "reasoning",
      label: t("story.scale.reasoningLabel"),
      tokens: summary.totals.reasoningTokens,
      share: summary.totals.reasoningTokens / tokenSum,
      color: "var(--chart-6)",
    },
    {
      key: "cached",
      label: t("story.scale.cachedLabel"),
      tokens: summary.totals.cachedTokens,
      share: summary.totals.cachedTokens / tokenSum,
      color: "var(--chart-3)",
    },
    {
      key: "cacheCreation",
      label: t("story.scale.cacheWriteLabel"),
      tokens: summary.totals.cacheCreationTokens,
      share: summary.totals.cacheCreationTokens / tokenSum,
      color: "var(--chart-7)",
    },
  ];

  return (
    <>
      <Card className="border border-border/70 ring-0 md:col-span-5">
        <CardHeader className="border-b border-border/60 pb-3">
          <CardTitle className="text-sm uppercase tracking-[0.16em]">
            {t("bento.tokenAnatomyTitle")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 pt-4">
          <div className="flex h-3 w-full overflow-hidden bg-muted">
            {composition.flatMap((item) =>
              item.share > 0
                ? [
                    <div
                      key={item.key}
                      style={{
                        width: `${Math.max(item.share * 100, 3)}%`,
                        backgroundColor: item.color,
                      }}
                    />,
                  ]
                : [],
            )}
          </div>

          <div className="space-y-2">
            {composition.map((item) => (
              <div
                key={item.key}
                className="flex items-center justify-between gap-2 text-xs tabular-nums"
              >
                <span className="inline-flex items-center gap-2 text-muted-foreground">
                  <span
                    className="inline-block size-2.5 shrink-0"
                    style={{ backgroundColor: item.color }}
                  />
                  <span>{item.label}</span>
                </span>
                <span className="font-semibold">
                  {formatTokenCount(item.tokens, locale)}{" "}
                  <span className="font-normal text-muted-foreground">
                    ({formatPercentage(item.share, locale)})
                  </span>
                </span>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-3 gap-2 border-t border-border/60 pt-3">
            <div className="border border-border/60 p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">
                {t("bento.cacheHitRate")}
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums">
                {formatPercentage(summary.totals.cacheHitRate, locale)}
              </div>
            </div>
            <div className="border border-border/60 p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">
                {t("bento.reasoningShare")}
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums">
                {formatPercentage(summary.totals.reasoningShare, locale)}
              </div>
            </div>
            <div className="border border-border/60 p-2.5">
              <div className="text-[10px] uppercase text-muted-foreground">
                {t("bento.outputShare")}
              </div>
              <div className="mt-1 text-sm font-semibold tabular-nums">
                {formatPercentage(summary.totals.outputShare, locale)}
              </div>
            </div>
          </div>
        </CardContent>
      </Card>

      <Card className="border border-border/70 ring-0 md:col-span-7">
        <CardHeader className="border-b border-border/60 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-sm uppercase tracking-[0.16em]">
              {t("bento.monthlyTitle")}
            </CardTitle>
            {summary.peakMonth ? (
              <Badge variant="outline">
                {t("bento.monthlyPeak", {
                  month: t(`months.${summary.peakMonth.month}`),
                })}
              </Badge>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="pt-4">
          <div className="h-[190px]">
            <AnnualMonthlyChart
              monthly={summary.monthly}
              peakMonth={summary.peakMonth?.month ?? null}
              locale={locale}
              accentColor="var(--chart-2)"
              barBaseColor="var(--chart-1)"
              labelColor="var(--muted-foreground)"
              peakLabelColor="var(--foreground)"
              ariaLabel={t("bento.monthlyTitle")}
            />
          </div>
        </CardContent>
      </Card>

      <Card className="border border-border/70 ring-0 md:col-span-12">
        <CardHeader className="border-b border-border/60 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm uppercase tracking-[0.16em]">
                <Calendar className="size-4" aria-hidden="true" />
                {t("bento.heatmapTitle", { year: summary.year })}
              </CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                {t("bento.heatmapSubtitle", {
                  year: summary.year,
                  days: summary.totals.activeDays,
                })}
              </CardDescription>
            </div>
            {summary.peakDay ? (
              <div className="border border-border/60 bg-muted/40 px-3 py-1.5 text-xs">
                <span className="text-muted-foreground">
                  {t("bento.peakDayTitle")}:{" "}
                </span>
                <strong className="tabular-nums">{summary.peakDay.date}</strong>{" "}
                <span className="text-muted-foreground">
                  (
                  {t("bento.peakDayMeta", {
                    tokens: formatTokenCount(
                      summary.peakDay.totalTokens,
                      locale,
                    ),
                    sessions: summary.peakDay.sessions,
                  })}
                  )
                </span>
              </div>
            ) : null}
          </div>
        </CardHeader>
        <CardContent className="space-y-3 pt-4">
          <div className="overflow-x-auto pb-1">
            <div className="min-w-[600px]">
              <AnnualMiniHeatmap
                year={summary.year}
                days={summary.heatmap}
                levels={palette.heatmapLevels}
                borderColor="var(--border)"
                ariaLabel={t("bento.heatmapTitle", { year: summary.year })}
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 text-[11px] text-muted-foreground">
            <span>{t("bento.less")}</span>
            <div className="flex items-center gap-1">
              {([0, 1, 2, 3, 4] as const).map((level) => (
                <span
                  key={`legend-${palette.id}-${level}`}
                  className="inline-block size-3 border border-border/50"
                  style={{ backgroundColor: palette.heatmapLevels[level] }}
                />
              ))}
            </div>
            <span>{t("bento.more")}</span>
          </div>
        </CardContent>
      </Card>
    </>
  );
}

function BentoArsenalAndArena({
  summary,
  locale,
}: {
  summary: AnnualSummaryData;
  locale: AppLocale;
}) {
  const t = useTranslations("annual");
  const tAchievements = useTranslations("achievements.items");

  const getAchievementTitle = (code: string) => {
    const key = `${code}.title`;
    if (typeof tAchievements.has === "function" && !tAchievements.has(key)) {
      return code;
    }
    return tAchievements(key);
  };

  return (
    <>
      <Card className="border border-border/70 ring-0 md:col-span-6">
        <CardHeader className="border-b border-border/60 pb-3">
          <CardTitle className="flex items-center gap-2 text-sm uppercase tracking-[0.16em]">
            <Wrench className="size-4" aria-hidden="true" />
            {t("bento.topToolsTitle")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 pt-4">
          {summary.topTools.length > 0 ? (
            summary.topTools.map((tool) => (
              <div key={tool.source} className="space-y-1.5">
                <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                  <span className="truncate font-semibold">{tool.label}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatTokenCount(tool.totalTokens, locale)} ·{" "}
                    {formatPercentage(tool.share, locale)}
                  </span>
                </div>
                <div className="h-2 w-full bg-muted">
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(tool.share * 100, 4)}%`,
                      backgroundColor: "var(--chart-1)",
                    }}
                  />
                </div>
              </div>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("bento.noTools")}
            </p>
          )}
        </CardContent>
      </Card>

      <Card className="border border-border/70 ring-0 md:col-span-6">
        <CardHeader className="border-b border-border/60 pb-3">
          <CardTitle className="flex items-center gap-2 text-sm uppercase tracking-[0.16em]">
            <Cpu className="size-4" aria-hidden="true" />
            {t("bento.topModelsTitle")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 pt-4">
          {summary.topModels.length > 0 ? (
            summary.topModels.map((model) => (
              <div
                key={`${model.source}:${model.model}`}
                className="space-y-1.5"
              >
                <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                  <span className="truncate font-semibold">{model.model}</span>
                  <span className="shrink-0 text-muted-foreground">
                    {formatTokenCount(model.totalTokens, locale)} ·{" "}
                    {formatPercentage(model.share, locale)}
                  </span>
                </div>
                <div className="h-2 w-full bg-muted">
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(model.share * 100, 4)}%`,
                      backgroundColor: "var(--chart-2)",
                    }}
                  />
                </div>
              </div>
            ))
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("bento.noModels")}
            </p>
          )}
        </CardContent>
      </Card>

      <Card className="border border-border/70 ring-0 md:col-span-7">
        <CardHeader className="border-b border-border/60 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="flex items-center gap-2 text-sm uppercase tracking-[0.16em]">
                <Clock className="size-4" aria-hidden="true" />
                {t("bento.rhythmTitle")}
              </CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                {t(`chronotypes.${summary.rhythm.chronotype}.label`)} ·{" "}
                {t(`chronotypes.${summary.rhythm.chronotype}.tagline`)}
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {summary.rhythm.peakHour !== null ? (
                <Badge variant="outline">
                  {t("bento.peakHour", {
                    hour: String(summary.rhythm.peakHour).padStart(2, "0"),
                  })}
                </Badge>
              ) : null}
              <Badge variant="secondary">
                {t("bento.weekendRatio", {
                  value: formatPercentage(summary.rhythm.weekendShare, locale),
                })}
              </Badge>
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-4">
          <div className="h-[168px]">
            <AnnualHourlyChart
              hourly={summary.rhythm.hourly}
              peakHour={summary.rhythm.peakHour}
              accentColor="var(--chart-3)"
              barBaseColor="var(--chart-1)"
              labelColor="var(--muted-foreground)"
              peakLabelColor="var(--foreground)"
              ariaLabel={t("bento.rhythmTitle")}
            />
          </div>
        </CardContent>
      </Card>

      <Card className="border border-border/70 ring-0 md:col-span-5">
        <CardHeader className="border-b border-border/60 pb-3">
          <CardTitle className="flex items-center gap-2 text-sm uppercase tracking-[0.16em]">
            <Trophy className="size-4" aria-hidden="true" />
            {t("bento.arenaTitle")}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 pt-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="border border-border/60 bg-muted/30 p-3">
              <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                {t("bento.globalRank")}
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums">
                {summary.ranking.globalRank !== null
                  ? `#${summary.ranking.globalRank}`
                  : t("bento.notRanked")}
              </div>
              {summary.ranking.topPercentile !== null ? (
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {t("bento.topPercentile", {
                    value: formatTopPercentileValue(
                      summary.ranking.topPercentile,
                    ),
                  })}
                </div>
              ) : null}
              {summary.ranking.totalRankedUsers > 0 ? (
                <div className="text-[11px] text-muted-foreground">
                  {t("bento.rankedOutOf", {
                    total:
                      summary.ranking.totalRankedUsers.toLocaleString(locale),
                  })}
                </div>
              ) : null}
            </div>

            <div className="border border-border/60 bg-muted/30 p-3">
              <div className="flex items-center gap-1 text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
                <Award className="size-3.5" aria-hidden="true" />
                {t("story.rhythm.arenaLevelLabel", {
                  level: summary.arena.level,
                })}
              </div>
              <div className="mt-1 text-2xl font-bold tabular-nums">
                {summary.arena.totalScore.toLocaleString(locale)}
              </div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">
                {t("bento.achievementsUnlocked", {
                  year: summary.year,
                  count: summary.arena.achievementsUnlockedInYear,
                })}
              </div>
            </div>
          </div>

          {summary.arena.highlightedAchievements.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {summary.arena.highlightedAchievements.map((achievement) => (
                <div
                  key={`${achievement.code}-${achievement.awardedAt}`}
                  className="inline-flex items-center gap-2 border border-border/60 px-2.5 py-1.5 text-xs"
                >
                  <AchievementBadge
                    iconKey={resolveAchievementIconKey(achievement.iconKey)}
                    tier={achievement.tier}
                    size="xs"
                  />
                  <span className="font-medium">
                    {getAchievementTitle(achievement.code)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </>
  );
}

function BentoComparisonsCard({
  summary,
  locale,
}: {
  summary: AnnualSummaryData;
  locale: AppLocale;
}) {
  const t = useTranslations("annual");

  return (
    <Card className="border border-border/70 ring-0 md:col-span-12">
      <CardHeader className="border-b border-border/60 pb-3">
        <CardTitle className="text-sm uppercase tracking-[0.16em]">
          {t("bento.comparisonsTitle")}
        </CardTitle>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-3 pt-4 sm:grid-cols-3">
        <div className="flex items-center gap-3.5 border border-border/60 bg-muted/20 p-4">
          <BookOpen
            className="size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div>
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.novelsTitle")}
            </div>
            <div className="mt-0.5 text-xl font-bold tabular-nums">
              {summary.comparisons.novelEquivalents.toLocaleString(locale, {
                maximumFractionDigits: 1,
              })}{" "}
              <span className="text-xs font-normal text-muted-foreground">
                {t("bento.novelsUnit")}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3.5 border border-border/60 bg-muted/20 p-4">
          <Code2
            className="size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div>
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.codeLinesTitle")}
            </div>
            <div className="mt-0.5 text-xl font-bold tabular-nums">
              {summary.comparisons.codeLinesEstimated.toLocaleString(locale)}{" "}
              <span className="text-xs font-normal text-muted-foreground">
                {t("bento.codeLinesUnit")}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3.5 border border-border/60 bg-muted/20 p-4">
          <Zap
            className="size-5 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
          <div>
            <div className="text-[11px] uppercase tracking-[0.12em] text-muted-foreground">
              {t("bento.cacheSavedTitle")}
            </div>
            <div className="mt-0.5 text-xl font-bold tabular-nums">
              {formatTokenCount(summary.comparisons.cacheSavedTokens, locale)}{" "}
              <span className="text-xs font-normal text-muted-foreground">
                {t("bento.cacheSavedUnit")}
              </span>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export function AnnualBentoGrid({
  summary,
  theme,
  locale,
  onOpenShareStudio,
}: AnnualBentoGridProps) {
  const t = useTranslations("annual");
  const palette = getAnnualThemePalette(theme);

  return (
    <section
      aria-label={t("header.tabs.cards")}
      data-slot="annual-bento-grid"
      className="grid grid-cols-1 gap-4 font-mono md:grid-cols-12"
    >
      <BentoHeroAndPersona
        summary={summary}
        palette={palette}
        locale={locale}
        onOpenShareStudio={onOpenShareStudio}
      />
      <BentoAnatomyAndCharts
        summary={summary}
        palette={palette}
        locale={locale}
      />
      <BentoArsenalAndArena summary={summary} locale={locale} />
      <BentoComparisonsCard summary={summary} locale={locale} />
    </section>
  );
}
