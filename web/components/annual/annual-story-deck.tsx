"use client";

import {
  ArrowLeft,
  ArrowRight,
  Award,
  BookOpen,
  Calendar,
  Clock,
  Code2,
  Cpu,
  Flame,
  LayoutGrid,
  RotateCcw,
  Share2,
  Sparkles,
  Wrench,
  Zap,
} from "lucide-react";
import { AnimatePresence, domAnimation, LazyMotion, m } from "motion/react";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { AchievementBadge } from "@/components/achievements/achievement-badge";
import { Button } from "@/components/ui/button";
import CountUp from "@/components/ui/count-up";
import type { AnnualCardTheme, AnnualSummaryData } from "@/lib/annual/types";
import type { AppLocale } from "@/lib/i18n";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";
import { cn } from "@/lib/utils";
import { AnnualHourlyChart, AnnualMonthlyChart } from "./annual-mini-charts";
import {
  ANNUAL_THEME_LIST,
  type AnnualThemePalette,
  buildAnnualCardBackground,
  buildAnnualGridOverlayStyle,
  formatTopPercentileValue,
  getAnnualThemePalette,
  resolveAchievementIconKey,
} from "./annual-themes";

const STORY_SLIDES = [
  "cover",
  "scale",
  "time",
  "arsenal",
  "rhythm",
  "finale",
] as const;

export interface AnnualStoryDeckProps {
  summary: AnnualSummaryData;
  theme: AnnualCardTheme;
  locale: AppLocale;
  onThemeChange: (theme: AnnualCardTheme) => void;
  onViewAllCards: () => void;
  onOpenShareStudio: () => void;
}

interface SlideCommonProps {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  locale: AppLocale;
}

function StoryCoverSlide({ summary, palette, locale }: SlideCommonProps) {
  const t = useTranslations("annual");

  const formatAnimatedTokens = useCallback(
    (value: number) => formatTokenCount(Math.round(value), locale),
    [locale],
  );

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-6 py-4 text-center">
      <span
        className="inline-flex items-center gap-2 border px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.22em]"
        style={{
          backgroundColor: palette.badgeBg,
          borderColor: palette.accentBorder,
          color: palette.badgeText,
        }}
      >
        <Sparkles className="size-3.5" aria-hidden="true" />
        {t("story.cover.eyebrow")}
      </span>

      <div className="space-y-2">
        <h2 className="text-2xl font-semibold tracking-tight sm:text-4xl">
          {t("story.cover.headline")}
        </h2>
        <p
          className="text-sm sm:text-base"
          style={{ color: palette.textSecondary }}
        >
          {t("story.cover.subheadline", { year: summary.year })}
        </p>
      </div>

      <div className="space-y-2 py-2">
        <div
          className="text-xs uppercase tracking-[0.22em]"
          style={{ color: palette.textMuted }}
        >
          {t("story.cover.totalTokensLabel")}
        </div>
        <div
          className="text-5xl font-bold tracking-tight tabular-nums sm:text-7xl"
          style={{ color: palette.accent }}
        >
          <CountUp
            to={summary.totals.totalTokens}
            duration={0.65}
            format={formatAnimatedTokens}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-2.5">
        {summary.ranking.topPercentile !== null ? (
          <span
            className="border px-3 py-1 text-xs font-semibold uppercase tracking-[0.14em]"
            style={{
              backgroundColor: palette.badgeBg,
              borderColor: palette.accentBorder,
              color: palette.badgeText,
            }}
          >
            {t("story.cover.topPercentileBadge", {
              value: formatTopPercentileValue(summary.ranking.topPercentile),
            })}
          </span>
        ) : null}

        {summary.ranking.globalRank !== null ? (
          <span
            className="border px-3 py-1 text-xs font-semibold"
            style={{
              backgroundColor: palette.surface,
              borderColor: palette.border,
              color: palette.textPrimary,
            }}
          >
            {t("story.cover.globalRankBadge", {
              rank: summary.ranking.globalRank,
            })}
          </span>
        ) : (
          <span
            className="border px-3 py-1 text-xs"
            style={{
              backgroundColor: palette.surface,
              borderColor: palette.border,
              color: palette.textSecondary,
            }}
          >
            {t("story.cover.unrankedBadge")}
          </span>
        )}

        <span
          className="border px-3 py-1 text-xs"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
            color: palette.textSecondary,
          }}
        >
          {t("story.cover.activeDaysPill", {
            days: summary.totals.activeDays,
          })}
        </span>
      </div>
    </div>
  );
}

function StoryScaleSlide({ summary, palette, locale }: SlideCommonProps) {
  const t = useTranslations("annual");

  const tokenSum = Math.max(
    summary.totals.inputTokens +
      summary.totals.outputTokens +
      summary.totals.reasoningTokens +
      summary.totals.cachedTokens +
      summary.totals.cacheCreationTokens,
    1,
  );

  const compositionItems = [
    {
      key: "input",
      label: t("story.scale.inputLabel"),
      tokens: summary.totals.inputTokens,
      share: summary.totals.inputTokens / tokenSum,
      color: palette.compositionColors.input,
    },
    {
      key: "output",
      label: t("story.scale.outputLabel"),
      tokens: summary.totals.outputTokens,
      share: summary.totals.outputTokens / tokenSum,
      color: palette.compositionColors.output,
    },
    {
      key: "reasoning",
      label: t("story.scale.reasoningLabel"),
      tokens: summary.totals.reasoningTokens,
      share: summary.totals.reasoningTokens / tokenSum,
      color: palette.compositionColors.reasoning,
    },
    {
      key: "cached",
      label: t("story.scale.cachedLabel"),
      tokens: summary.totals.cachedTokens,
      share: summary.totals.cachedTokens / tokenSum,
      color: palette.compositionColors.cached,
    },
    {
      key: "cacheCreation",
      label: t("story.scale.cacheWriteLabel"),
      tokens: summary.totals.cacheCreationTokens,
      share: summary.totals.cacheCreationTokens / tokenSum,
      color: palette.compositionColors.cacheCreation,
    },
  ];

  return (
    <div className="mx-auto w-full max-w-4xl space-y-6">
      <div className="space-y-1.5">
        <div
          className="text-[11px] font-semibold uppercase tracking-[0.22em]"
          style={{ color: palette.accent }}
        >
          {t("story.scale.eyebrow")}
        </div>
        <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {t("story.scale.title")}
        </h2>
        <p className="text-sm" style={{ color: palette.textSecondary }}>
          {t("story.scale.subtitle")}
        </p>
      </div>

      <div
        className="space-y-4 border p-4 sm:p-5"
        style={{
          backgroundColor: palette.surfaceStrong,
          borderColor: palette.border,
        }}
      >
        <div
          className="flex h-4 w-full overflow-hidden"
          style={{ backgroundColor: palette.surface }}
        >
          {compositionItems.flatMap((item) =>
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

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {compositionItems.map((item) => (
            <div
              key={item.key}
              className="border p-2.5"
              style={{
                backgroundColor: palette.surface,
                borderColor: palette.border,
              }}
            >
              <div className="flex items-center gap-1.5 text-[11px]">
                <span
                  className="inline-block size-2 shrink-0"
                  style={{ backgroundColor: item.color }}
                />
                <span className="truncate" style={{ color: palette.textMuted }}>
                  {item.label}
                </span>
              </div>
              <div className="mt-1.5 text-sm font-semibold tabular-nums">
                {formatTokenCount(item.tokens, locale)}
              </div>
              <div
                className="text-[11px] tabular-nums"
                style={{ color: palette.textSecondary }}
              >
                {formatPercentage(item.share, locale)}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
        <div
          className="border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.accentBorder,
          }}
        >
          <div
            className="text-[10px] uppercase tracking-[0.16em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.scale.estimatedCostLabel")}
          </div>
          <div
            className="mt-2 text-2xl font-bold tabular-nums"
            style={{ color: palette.accent }}
          >
            {summary.totals.estimatedCostUsd !== null
              ? formatUsdAmount(summary.totals.estimatedCostUsd, locale, {
                  compact: true,
                })
              : t("card.notAvailable")}
          </div>
        </div>

        <div
          className="flex items-start gap-3 border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <BookOpen
            className="mt-0.5 size-4 shrink-0"
            style={{ color: palette.accent }}
            aria-hidden="true"
          />
          <div className="text-sm font-semibold">
            {t("story.scale.novelsFact", {
              count: summary.comparisons.novelEquivalents.toLocaleString(
                locale,
                { maximumFractionDigits: 1 },
              ),
            })}
          </div>
        </div>

        <div
          className="flex items-start gap-3 border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <Code2
            className="mt-0.5 size-4 shrink-0"
            style={{ color: palette.accent }}
            aria-hidden="true"
          />
          <div className="text-sm font-semibold">
            {t("story.scale.codeLinesFact", {
              count:
                summary.comparisons.codeLinesEstimated.toLocaleString(locale),
            })}
          </div>
        </div>

        <div
          className="flex items-start gap-3 border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <Zap
            className="mt-0.5 size-4 shrink-0"
            style={{ color: palette.accent }}
            aria-hidden="true"
          />
          <div className="text-sm font-semibold">
            {t("story.scale.cacheSavedFact", {
              tokens: formatTokenCount(
                summary.comparisons.cacheSavedTokens,
                locale,
              ),
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function StoryTimeSlide({ summary, palette, locale }: SlideCommonProps) {
  const t = useTranslations("annual");

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5">
      <div className="space-y-1.5">
        <div
          className="text-[11px] font-semibold uppercase tracking-[0.22em]"
          style={{ color: palette.accent }}
        >
          {t("story.time.eyebrow")}
        </div>
        <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {t("story.time.title")}
        </h2>
        <p className="text-sm" style={{ color: palette.textSecondary }}>
          {t("story.time.subtitle", { year: summary.year })}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div
          className="border p-3.5"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <div
            className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em]"
            style={{ color: palette.textMuted }}
          >
            <Calendar className="size-3.5" aria-hidden="true" />
            {t("story.time.activeDaysLabel")}
          </div>
          <div className="mt-1.5 text-2xl font-bold tabular-nums">
            {summary.totals.activeDays}
          </div>
          <div
            className="mt-0.5 text-[11px]"
            style={{ color: palette.textSecondary }}
          >
            {t("story.time.activeRatioValue", {
              value: formatPercentage(summary.totals.activeRatio, locale),
            })}
          </div>
        </div>

        <div
          className="border p-3.5"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.accentBorder,
          }}
        >
          <div
            className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em]"
            style={{ color: palette.textMuted }}
          >
            <Flame
              className="size-3.5"
              style={{ color: palette.accent }}
              aria-hidden="true"
            />
            {t("story.time.longestStreakLabel")}
          </div>
          <div
            className="mt-1.5 text-2xl font-bold tabular-nums"
            style={{ color: palette.accent }}
          >
            {t("story.time.longestStreakValue", {
              days: summary.streaks.longestStreak,
            })}
          </div>
          {summary.streaks.longestStreakStart &&
          summary.streaks.longestStreakEnd ? (
            <div
              className="mt-0.5 truncate text-[11px]"
              style={{ color: palette.textSecondary }}
            >
              {t("story.time.streakRange", {
                start: summary.streaks.longestStreakStart,
                end: summary.streaks.longestStreakEnd,
              })}
            </div>
          ) : null}
        </div>

        <div
          className="border p-3.5"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <div
            className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.14em]"
            style={{ color: palette.textMuted }}
          >
            <Clock className="size-3.5" aria-hidden="true" />
            {t("story.time.activeTimeLabel")}
          </div>
          <div className="mt-1.5 text-2xl font-bold tabular-nums">
            {formatDuration(summary.totals.totalActiveSeconds, {
              compact: true,
            })}
          </div>
          {summary.streaks.firstActiveDate ? (
            <div
              className="mt-0.5 truncate text-[11px]"
              style={{ color: palette.textSecondary }}
            >
              {t("story.time.firstActiveLabel")}:{" "}
              {summary.streaks.firstActiveDate}
            </div>
          ) : null}
        </div>

        <div
          className="border p-3.5"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <div
            className="text-[10px] uppercase tracking-[0.14em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.time.peakDayLabel")}
          </div>
          <div className="mt-1.5 text-lg font-bold tabular-nums">
            {summary.peakDay?.date ?? t("card.notAvailable")}
          </div>
          {summary.peakDay ? (
            <div
              className="mt-0.5 text-[11px]"
              style={{ color: palette.textSecondary }}
            >
              {t("story.time.peakDayMeta", {
                tokens: formatTokenCount(summary.peakDay.totalTokens, locale),
                sessions: summary.peakDay.sessions,
              })}
            </div>
          ) : null}
        </div>
      </div>

      <div
        className="border p-4"
        style={{
          backgroundColor: palette.surfaceStrong,
          borderColor: palette.border,
        }}
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span
            className="uppercase tracking-[0.16em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.time.peakMonthLabel")}:{" "}
            <strong style={{ color: palette.accent }}>
              {summary.peakMonth
                ? t(`months.${summary.peakMonth.month}`)
                : t("card.notAvailable")}
            </strong>
          </span>
          {summary.peakMonth ? (
            <span style={{ color: palette.textSecondary }}>
              {t("story.time.peakMonthMeta", {
                tokens: formatTokenCount(summary.peakMonth.totalTokens, locale),
                days: summary.peakMonth.activeDays,
              })}
            </span>
          ) : null}
        </div>
        <div className="h-[152px]">
          <AnnualMonthlyChart
            monthly={summary.monthly}
            peakMonth={summary.peakMonth?.month ?? null}
            locale={locale}
            accentColor={palette.accent}
            barBaseColor={palette.border}
            labelColor={palette.textMuted}
            peakLabelColor={palette.textPrimary}
            ariaLabel={t("bento.monthlyTitle")}
          />
        </div>
      </div>
    </div>
  );
}

function StoryArsenalSlide({ summary, palette, locale }: SlideCommonProps) {
  const t = useTranslations("annual");
  const topTool = summary.topTools[0] ?? null;
  const topModel = summary.topModels[0] ?? null;

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5">
      <div className="space-y-1.5">
        <div
          className="text-[11px] font-semibold uppercase tracking-[0.22em]"
          style={{ color: palette.accent }}
        >
          {t("story.arsenal.eyebrow")}
        </div>
        <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {t("story.arsenal.title")}
        </h2>
        <p className="text-sm" style={{ color: palette.textSecondary }}>
          {t("story.arsenal.subtitle")}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div
          className="space-y-3 border p-4 sm:p-5"
          style={{
            backgroundColor: palette.surfaceStrong,
            borderColor: palette.border,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[11px] uppercase tracking-[0.16em]"
              style={{ color: palette.textMuted }}
            >
              <Wrench className="size-3.5" aria-hidden="true" />
              {t("story.arsenal.topToolLabel")}
            </span>
            <span
              className="text-[11px]"
              style={{ color: palette.textSecondary }}
            >
              {t("story.arsenal.distinctTools", {
                count: summary.distinctToolCount,
              })}
            </span>
          </div>
          <div
            className="truncate text-2xl font-bold"
            style={{ color: palette.accent }}
          >
            {topTool?.label ?? t("card.notAvailable")}
          </div>
          {topTool ? (
            <div className="text-xs" style={{ color: palette.textSecondary }}>
              {t("story.arsenal.shareOfYear", {
                value: formatPercentage(topTool.share, locale),
              })}
            </div>
          ) : null}
          <div className="space-y-2 pt-2">
            {summary.topTools.slice(0, 4).map((tool) => (
              <div key={tool.source} className="space-y-1">
                <div className="flex items-center justify-between text-xs tabular-nums">
                  <span className="truncate font-semibold">{tool.label}</span>
                  <span style={{ color: palette.textSecondary }}>
                    {formatTokenCount(tool.totalTokens, locale)} ·{" "}
                    {formatPercentage(tool.share, locale)}
                  </span>
                </div>
                <div
                  className="h-1.5 w-full"
                  style={{ backgroundColor: palette.surface }}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(tool.share * 100, 4)}%`,
                      backgroundColor: palette.accent,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        <div
          className="space-y-3 border p-4 sm:p-5"
          style={{
            backgroundColor: palette.surfaceStrong,
            borderColor: palette.border,
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[11px] uppercase tracking-[0.16em]"
              style={{ color: palette.textMuted }}
            >
              <Cpu className="size-3.5" aria-hidden="true" />
              {t("story.arsenal.topModelLabel")}
            </span>
            <span
              className="text-[11px]"
              style={{ color: palette.textSecondary }}
            >
              {t("story.arsenal.distinctModels", {
                count: summary.distinctModelCount,
              })}
            </span>
          </div>
          <div
            className="truncate text-2xl font-bold"
            style={{ color: palette.accentSecondary }}
          >
            {topModel?.model ?? t("card.notAvailable")}
          </div>
          {topModel ? (
            <div className="text-xs" style={{ color: palette.textSecondary }}>
              {t("story.arsenal.shareOfYear", {
                value: formatPercentage(topModel.share, locale),
              })}
            </div>
          ) : null}
          <div className="space-y-2 pt-2">
            {summary.topModels.slice(0, 4).map((model) => (
              <div key={`${model.source}:${model.model}`} className="space-y-1">
                <div className="flex items-center justify-between text-xs tabular-nums">
                  <span className="truncate font-semibold">{model.model}</span>
                  <span style={{ color: palette.textSecondary }}>
                    {formatTokenCount(model.totalTokens, locale)} ·{" "}
                    {formatPercentage(model.share, locale)}
                  </span>
                </div>
                <div
                  className="h-1.5 w-full"
                  style={{ backgroundColor: palette.surface }}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(model.share * 100, 4)}%`,
                      backgroundColor: palette.accentSecondary,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <div
          className="flex items-center justify-between border px-4 py-3"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <span
            className="text-xs uppercase tracking-[0.14em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.arsenal.cacheHitRateLabel")}
          </span>
          <span
            className="text-lg font-bold tabular-nums"
            style={{ color: palette.accent }}
          >
            {formatPercentage(summary.totals.cacheHitRate, locale)}
          </span>
        </div>

        <div
          className="flex items-center justify-between border px-4 py-3"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <span
            className="text-xs uppercase tracking-[0.14em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.arsenal.reasoningShareLabel")}
          </span>
          <span
            className="text-lg font-bold tabular-nums"
            style={{ color: palette.accentSecondary }}
          >
            {formatPercentage(summary.totals.reasoningShare, locale)}
          </span>
        </div>
      </div>
    </div>
  );
}

function StoryRhythmSlide({ summary, palette, locale }: SlideCommonProps) {
  const t = useTranslations("annual");
  const tAchievements = useTranslations("achievements.items");
  const peakHour = summary.rhythm.peakHour;
  const peakHourStr =
    peakHour !== null ? String(peakHour).padStart(2, "0") : null;
  const nextPeakHourStr =
    peakHour !== null ? String((peakHour + 1) % 24).padStart(2, "0") : null;

  const getAchievementTitle = (code: string) => {
    const key = `${code}.title`;
    if (typeof tAchievements.has === "function" && !tAchievements.has(key)) {
      return code;
    }
    return tAchievements(key);
  };

  return (
    <div className="mx-auto w-full max-w-4xl space-y-5">
      <div className="space-y-1.5">
        <div
          className="text-[11px] font-semibold uppercase tracking-[0.22em]"
          style={{ color: palette.accent }}
        >
          {t("story.rhythm.eyebrow")}
        </div>
        <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          {t("story.rhythm.title")}
        </h2>
        <p className="text-sm" style={{ color: palette.textSecondary }}>
          {t("story.rhythm.subtitle")}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div
          className="border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.accentBorder,
          }}
        >
          <div
            className="text-[10px] uppercase tracking-[0.16em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.rhythm.chronotypeLabel")}
          </div>
          <div
            className="mt-1.5 text-xl font-bold"
            style={{ color: palette.accent }}
          >
            {t(`chronotypes.${summary.rhythm.chronotype}.label`)}
          </div>
          <p className="mt-1 text-xs" style={{ color: palette.textSecondary }}>
            {t(`chronotypes.${summary.rhythm.chronotype}.tagline`)}
          </p>
        </div>

        <div
          className="border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <div
            className="text-[10px] uppercase tracking-[0.16em]"
            style={{ color: palette.textMuted }}
          >
            {t("story.rhythm.peakHourLabel")}
          </div>
          <div className="mt-1.5 text-xl font-bold tabular-nums">
            {peakHourStr && nextPeakHourStr
              ? t("story.rhythm.peakHourValue", {
                  hour: peakHourStr,
                  nextHour: nextPeakHourStr,
                })
              : t("card.notAvailable")}
          </div>
          <div
            className="mt-1 text-xs"
            style={{ color: palette.textSecondary }}
          >
            {t("story.rhythm.weekendShareValue", {
              value: formatPercentage(summary.rhythm.weekendShare, locale),
            })}
          </div>
        </div>

        <div
          className="border p-4"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
          }}
        >
          <div
            className="flex items-center gap-1.5 text-[10px] uppercase tracking-[0.16em]"
            style={{ color: palette.textMuted }}
          >
            <Award className="size-3.5" aria-hidden="true" />
            {t("story.rhythm.arenaLevelLabel", {
              level: summary.arena.level,
            })}
          </div>
          <div className="mt-1.5 text-xl font-bold tabular-nums">
            {t("story.rhythm.arenaScoreLabel", {
              score: summary.arena.totalScore.toLocaleString(locale),
            })}
          </div>
          <div
            className="mt-1 text-xs"
            style={{ color: palette.textSecondary }}
          >
            {summary.arena.achievementsUnlockedInYear > 0
              ? t("story.rhythm.achievementsCount", {
                  year: summary.year,
                  count: summary.arena.achievementsUnlockedInYear,
                })
              : t("story.rhythm.noAchievementsYear", {
                  year: summary.year,
                })}
          </div>
        </div>
      </div>

      <div
        className="border p-4"
        style={{
          backgroundColor: palette.surfaceStrong,
          borderColor: palette.border,
        }}
      >
        <div className="h-[136px]">
          <AnnualHourlyChart
            hourly={summary.rhythm.hourly}
            peakHour={summary.rhythm.peakHour}
            accentColor={palette.accent}
            barBaseColor={palette.border}
            labelColor={palette.textMuted}
            peakLabelColor={palette.textPrimary}
            ariaLabel={t("bento.rhythmTitle")}
          />
        </div>
      </div>

      {summary.arena.highlightedAchievements.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          {summary.arena.highlightedAchievements
            .slice(0, 5)
            .map((achievement) => (
              <div
                key={`${achievement.code}-${achievement.awardedAt}`}
                className="flex items-center gap-2.5 border px-3 py-1.5"
                style={{
                  backgroundColor: palette.surface,
                  borderColor: palette.border,
                }}
              >
                <AchievementBadge
                  iconKey={resolveAchievementIconKey(achievement.iconKey)}
                  tier={achievement.tier}
                  size="xs"
                />
                <span className="text-xs font-semibold">
                  {getAchievementTitle(achievement.code)}
                </span>
              </div>
            ))}
        </div>
      ) : null}
    </div>
  );
}

function StoryFinaleSlide({
  summary,
  palette,
  onOpenShareStudio,
  onViewAllCards,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  onOpenShareStudio: () => void;
  onViewAllCards: () => void;
}) {
  const t = useTranslations("annual");

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col items-center gap-6 py-4 text-center">
      <span
        className="border px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.22em]"
        style={{
          backgroundColor: palette.badgeBg,
          borderColor: palette.accentBorder,
          color: palette.badgeText,
        }}
      >
        {t("story.finale.eyebrow")}
      </span>

      <div className="space-y-1.5">
        <p
          className="text-xs uppercase tracking-[0.22em]"
          style={{ color: palette.textMuted }}
        >
          {t("story.finale.yourArchetype")}
        </p>
        <h2 className="text-3xl font-semibold tracking-tight sm:text-5xl">
          {t(`personas.${summary.persona}.title`)}
        </h2>
        <div
          className="inline-block border px-3 py-0.5 text-xs font-semibold uppercase tracking-[0.2em]"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.accentBorder,
            color: palette.accent,
          }}
        >
          {t(`personas.${summary.persona}.badge`)}
        </div>
      </div>

      <p
        className="max-w-xl text-sm sm:text-base"
        style={{ color: palette.textSecondary }}
      >
        {t(`personas.${summary.persona}.tagline`)}
      </p>

      <div
        className="border px-5 py-3 text-sm font-semibold"
        style={{
          backgroundColor: palette.surfaceStrong,
          borderColor: palette.border,
          color: palette.textPrimary,
        }}
      >
        {t("story.finale.newYearWish", {
          nextYear: summary.year + 1,
        })}
      </div>

      <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
        <Button
          type="button"
          onClick={onOpenShareStudio}
          className="h-10 gap-2 px-5 font-semibold"
          style={{
            backgroundColor: palette.accent,
            color: "#111111",
          }}
        >
          <Share2 className="size-4" aria-hidden="true" />
          <span>{t("story.finale.exportCardCta")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          onClick={onViewAllCards}
          className="h-10 gap-2 px-5 hover:bg-white/10"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
            color: palette.textPrimary,
          }}
        >
          <LayoutGrid className="size-4" aria-hidden="true" />
          <span>{t("story.finale.exploreBentoCta")}</span>
        </Button>
      </div>
    </div>
  );
}

function StoryDeckHeader({
  slideIndex,
  totalSlides,
  theme,
  palette,
  onSelectSlide,
  onThemeChange,
  onViewAllCards,
}: {
  slideIndex: number;
  totalSlides: number;
  theme: AnnualCardTheme;
  palette: AnnualThemePalette;
  onSelectSlide: (index: number) => void;
  onThemeChange: (theme: AnnualCardTheme) => void;
  onViewAllCards: () => void;
}) {
  const t = useTranslations("annual");

  return (
    <div className="space-y-3">
      <div
        className="grid grid-cols-6 gap-1.5"
        role="tablist"
        aria-label={t("header.tabs.story")}
      >
        {STORY_SLIDES.map((slideId, index) => {
          const isActive = index === slideIndex;
          const isCompleted = index < slideIndex;
          return (
            <button
              key={slideId}
              type="button"
              role="tab"
              aria-selected={isActive}
              aria-label={t("story.goToSlide", { index: index + 1 })}
              onClick={() => onSelectSlide(index)}
              className="group py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span
                className="block h-1.5 w-full transition-opacity"
                style={{
                  backgroundColor:
                    isActive || isCompleted ? palette.accent : palette.border,
                  opacity: isActive ? 1 : isCompleted ? 0.65 : 0.4,
                }}
              />
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          className="text-xs uppercase tracking-[0.18em]"
          style={{ color: palette.textMuted }}
        >
          {t("story.slideCounter", {
            current: slideIndex + 1,
            total: totalSlides,
          })}
        </div>

        <div className="flex items-center gap-2">
          <div
            className="flex items-center gap-1 border px-1.5 py-1"
            style={{
              backgroundColor: palette.surfaceStrong,
              borderColor: palette.border,
            }}
          >
            {ANNUAL_THEME_LIST.map((themeItem) => {
              const selected = themeItem.id === theme;
              return (
                <button
                  key={themeItem.id}
                  type="button"
                  aria-label={t(`themes.${themeItem.id}`)}
                  aria-pressed={selected}
                  title={t(`themes.${themeItem.id}`)}
                  onClick={() => onThemeChange(themeItem.id)}
                  className={cn(
                    "size-4 border transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "scale-110 ring-1 ring-white"
                      : "opacity-70 hover:opacity-100",
                  )}
                  style={{
                    background: themeItem.swatchGradient,
                    borderColor: selected
                      ? palette.accent
                      : "rgba(255,255,255,0.28)",
                  }}
                />
              );
            })}
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onViewAllCards}
            className="h-7 border px-2.5 text-xs hover:bg-white/10"
            style={{
              borderColor: palette.border,
              color: palette.textPrimary,
            }}
          >
            <LayoutGrid className="size-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">{t("story.viewAllCards")}</span>
          </Button>
        </div>
      </div>
    </div>
  );
}

function StoryDeckFooter({
  slideIndex,
  totalSlides,
  palette,
  onPrev,
  onNext,
  onReplay,
  onOpenShareStudio,
}: {
  slideIndex: number;
  totalSlides: number;
  palette: AnnualThemePalette;
  onPrev: () => void;
  onNext: () => void;
  onReplay: () => void;
  onOpenShareStudio: () => void;
}) {
  const t = useTranslations("annual");

  return (
    <div
      className="flex flex-wrap items-center justify-between gap-3 border-t pt-4"
      style={{ borderColor: palette.border }}
    >
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onPrev}
          disabled={slideIndex === 0}
          className="gap-1.5 hover:bg-white/10"
          style={{
            backgroundColor: palette.surface,
            borderColor: palette.border,
            color: palette.textPrimary,
          }}
        >
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          <span>{t("story.previous")}</span>
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onReplay}
          className="gap-1.5 hover:bg-white/10"
          style={{ color: palette.textSecondary }}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          <span>{t("story.replay")}</span>
        </Button>
      </div>

      <div
        className="hidden text-[11px] sm:block"
        style={{ color: palette.textMuted }}
      >
        {t("story.keyboardHint")}
      </div>

      <div className="flex items-center gap-2">
        {slideIndex < totalSlides - 1 ? (
          <Button
            type="button"
            size="sm"
            onClick={onNext}
            className="gap-1.5 font-semibold"
            style={{
              backgroundColor: palette.accent,
              color: "#111111",
            }}
          >
            <span>{t("story.next")}</span>
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            onClick={onOpenShareStudio}
            className="gap-1.5 font-semibold"
            style={{
              backgroundColor: palette.accent,
              color: "#111111",
            }}
          >
            <Share2 className="size-3.5" aria-hidden="true" />
            <span>{t("story.openShareStudio")}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

export function AnnualStoryDeck({
  summary,
  theme,
  locale,
  onThemeChange,
  onViewAllCards,
  onOpenShareStudio,
}: AnnualStoryDeckProps) {
  const t = useTranslations("annual");
  const [slideIndex, setSlideIndex] = useState(0);
  const [countRunKey, setCountRunKey] = useState(0);

  const palette = getAnnualThemePalette(theme);
  const totalSlides = STORY_SLIDES.length;
  const activeSlide = STORY_SLIDES[slideIndex] ?? "cover";

  const goPrev = useCallback(() => {
    setSlideIndex((current) => Math.max(0, current - 1));
  }, []);

  const goNext = useCallback(() => {
    setSlideIndex((current) => Math.min(STORY_SLIDES.length - 1, current + 1));
  }, []);

  const handleReplay = useCallback(() => {
    setSlideIndex(0);
    setCountRunKey((current) => current + 1);
  }, []);

  const handleKeyDownEvent = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }

    if (event.key === "ArrowRight") {
      event.preventDefault();
      goNext();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      goPrev();
    }
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      handleKeyDownEvent(event);
    };
    window.addEventListener("keydown", listener);
    return () => {
      window.removeEventListener("keydown", listener);
    };
  }, []);

  return (
    <LazyMotion features={domAnimation}>
      <section
        aria-label={t("header.tabs.story")}
        data-slot="annual-story-deck"
        data-slide={activeSlide}
        className="relative overflow-hidden border font-mono"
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

        <div className="relative flex min-h-[540px] flex-col justify-between p-5 sm:min-h-[600px] sm:p-8">
          <StoryDeckHeader
            slideIndex={slideIndex}
            totalSlides={totalSlides}
            theme={theme}
            palette={palette}
            onSelectSlide={setSlideIndex}
            onThemeChange={onThemeChange}
            onViewAllCards={onViewAllCards}
          />

          <div className="my-6 flex-1">
            <AnimatePresence mode="wait">
              <m.div
                key={`${activeSlide}-${countRunKey}`}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -12 }}
                transition={{ duration: 0.22, ease: "easeOut" }}
                className="flex h-full flex-col justify-center"
              >
                {activeSlide === "cover" ? (
                  <StoryCoverSlide
                    summary={summary}
                    palette={palette}
                    locale={locale}
                  />
                ) : null}
                {activeSlide === "scale" ? (
                  <StoryScaleSlide
                    summary={summary}
                    palette={palette}
                    locale={locale}
                  />
                ) : null}
                {activeSlide === "time" ? (
                  <StoryTimeSlide
                    summary={summary}
                    palette={palette}
                    locale={locale}
                  />
                ) : null}
                {activeSlide === "arsenal" ? (
                  <StoryArsenalSlide
                    summary={summary}
                    palette={palette}
                    locale={locale}
                  />
                ) : null}
                {activeSlide === "rhythm" ? (
                  <StoryRhythmSlide
                    summary={summary}
                    palette={palette}
                    locale={locale}
                  />
                ) : null}
                {activeSlide === "finale" ? (
                  <StoryFinaleSlide
                    summary={summary}
                    palette={palette}
                    onOpenShareStudio={onOpenShareStudio}
                    onViewAllCards={onViewAllCards}
                  />
                ) : null}
              </m.div>
            </AnimatePresence>
          </div>

          <StoryDeckFooter
            slideIndex={slideIndex}
            totalSlides={totalSlides}
            palette={palette}
            onPrev={goPrev}
            onNext={goNext}
            onReplay={handleReplay}
            onOpenShareStudio={onOpenShareStudio}
          />
        </div>
      </section>
    </LazyMotion>
  );
}
