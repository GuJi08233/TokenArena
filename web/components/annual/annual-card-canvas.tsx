"use client";

import Image from "next/image";
import { useTranslations } from "next-intl";
import { useEffect } from "react";
import QRCode from "react-qr-code";
import type {
  AnnualCardTemplate,
  AnnualCardTheme,
  AnnualSummaryData,
} from "@/lib/annual/types";
import type { AppLocale } from "@/lib/i18n";
import { getAppOrigin } from "@/lib/site-url";
import {
  formatDuration,
  formatPercentage,
  formatTokenCount,
  formatUsdAmount,
} from "@/lib/usage/format";
import { cn } from "@/lib/utils";
import { AnnualHourlyChart, AnnualMonthlyChart } from "./annual-mini-charts";
import {
  type AnnualThemePalette,
  buildAnnualCardBackground,
  buildAnnualGridOverlayStyle,
  formatTopPercentileValue,
  getAnnualThemePalette,
} from "./annual-themes";

export interface AnnualCardPrivacy {
  hideCost: boolean;
  hideUsername: boolean;
}

export interface AnnualCardCanvasProps {
  summary: AnnualSummaryData;
  template: AnnualCardTemplate;
  theme: AnnualCardTheme;
  privacy: AnnualCardPrivacy;
  locale: AppLocale;
  appOrigin?: string;
  size?: "preview" | "export";
  className?: string;
  onReady?: () => void;
}

type TranslationFn = (
  key: string,
  values?: Record<string, string | number>,
) => string;

const DEFAULT_SITE_ORIGIN = "https://token.yishiguji.com";

export function resolveAnnualOrigin(appOrigin?: string): string {
  const candidate = appOrigin?.trim() || getAppOrigin() || DEFAULT_SITE_ORIGIN;
  return candidate.replace(/\/$/, "");
}

export function buildAnnualPublicUrl(input: {
  locale: AppLocale;
  username: string;
  year: number;
  theme: AnnualCardTheme;
  appOrigin?: string;
}): string {
  const origin = resolveAnnualOrigin(input.appOrigin);
  return `${origin}/${input.locale}/u/${encodeURIComponent(input.username)}/annual/${input.year}?theme=${encodeURIComponent(input.theme)}`;
}

export function buildAnnualCardSvgUrl(input: {
  locale: AppLocale;
  username: string;
  year: number;
  theme: AnnualCardTheme;
  appOrigin?: string;
}): string {
  const origin = resolveAnnualOrigin(input.appOrigin);
  return `${origin}/${input.locale}/u/${encodeURIComponent(input.username)}/annual/${input.year}/card.svg?theme=${encodeURIComponent(input.theme)}`;
}

function getDisplayUser(
  summary: AnnualSummaryData,
  privacy: AnnualCardPrivacy,
  t: TranslationFn,
) {
  return privacy.hideUsername
    ? t("card.anonymousBuilder")
    : `@${summary.user.username}`;
}

function getDisplayCost(
  summary: AnnualSummaryData,
  privacy: AnnualCardPrivacy,
  locale: AppLocale,
  t: TranslationFn,
) {
  if (
    privacy.hideCost ||
    summary.totals.estimatedCostUsd === null ||
    summary.totals.estimatedCostUsd <= 0
  ) {
    return t("card.hiddenValue");
  }

  return formatUsdAmount(summary.totals.estimatedCostUsd, locale, {
    compact: true,
  });
}

function tearNoise01(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453123;
  return x - Math.floor(x);
}

function pct(value: number): string {
  return `${value.toFixed(4)}%`;
}

function buildAnnualReceiptClipPath(
  teeth: number,
  maxDepthPct: number,
): string {
  const pts: string[] = [];

  const valleyDepth = (i: number, phase: number) => {
    const body = 0.22 + 0.78 * tearNoise01(i * 17 + phase);
    const dip = tearNoise01(i * 41 + phase) > 0.88 ? 0.58 : 1;
    return maxDepthPct * body * dip;
  };

  const peakDepth = (i: number, phase: number) =>
    maxDepthPct * (0.015 + 0.14 * tearNoise01(i * 29 + phase));

  let topLeftY = 0;

  for (let i = 0; i <= teeth; i++) {
    const x = (i / teeth) * 100;
    const y = i % 2 === 0 ? valleyDepth(i, 11) : peakDepth(i, 103);
    if (i === 0) {
      topLeftY = y;
    }
    pts.push(`${pct(x)} ${pct(y)}`);
  }

  pts.push("100% 100%");

  for (let i = teeth; i >= 0; i--) {
    const x = (i / teeth) * 100;
    const depth = i % 2 === 0 ? valleyDepth(i, 67) : peakDepth(i, 179);
    pts.push(`${pct(x)} ${pct(100 - depth)}`);
  }

  pts.push(`0% ${pct(topLeftY)}`);
  return `polygon(${pts.join(", ")})`;
}

function AnnualReceiptBarcode({
  value,
  isExport,
  ariaLabel,
}: {
  value: string;
  isExport: boolean;
  ariaLabel: string;
}) {
  const bars = Array.from(value)
    .flatMap((char, charIdx) => {
      const code = char.charCodeAt(0) + charIdx * 17;
      return [
        { id: `b-${charIdx}-0-${code}`, width: 1 + (code % 3) },
        { id: `b-${charIdx}-1-${code}`, width: 1 },
        { id: `b-${charIdx}-2-${code}`, width: 2 + (code % 2) },
        { id: `b-${charIdx}-3-${code}`, width: 1 },
      ];
    })
    .slice(0, 92);

  return (
    <div
      role="img"
      aria-label={ariaLabel}
      className={cn(
        "flex w-full justify-center overflow-hidden text-[var(--receipt-paper-fg-strong)]",
        isExport ? "h-[58px] gap-1" : "h-9 gap-0.5 sm:h-10",
      )}
    >
      {bars.map((bar) => (
        <span
          key={bar.id}
          className="h-full bg-current"
          style={{ width: bar.width }}
        />
      ))}
    </div>
  );
}

function ReceiptRow({
  label,
  value,
  strong = false,
  isExport,
}: {
  label: string;
  value: string;
  strong?: boolean;
  isExport: boolean;
}) {
  return (
    <div
      className={cn(
        "flex w-full items-baseline justify-between gap-4 font-mono tabular-nums",
        isExport ? "text-[22px]" : "text-[12px] sm:text-[13px]",
        strong
          ? "font-bold text-[var(--receipt-paper-fg-strong)]"
          : "font-medium text-[var(--receipt-paper-fg)]",
      )}
    >
      <span className="min-w-0 flex-1 truncate uppercase">{label}</span>
      <span className="max-w-[58%] shrink-0 truncate text-right uppercase">
        {value}
      </span>
    </div>
  );
}

function ReceiptHeader({
  year,
  qrValue,
  isExport,
  t,
}: {
  year: number;
  qrValue: string;
  isExport: boolean;
  t: TranslationFn;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {isExport ? (
          <Image
            src="/logo_dark.svg"
            alt=""
            width={52}
            height={52}
            draggable={false}
            unoptimized
            className="size-13 shrink-0 select-none"
          />
        ) : (
          <>
            <Image
              src="/logo_dark.svg"
              alt=""
              width={36}
              height={36}
              draggable={false}
              unoptimized
              className="block size-9 shrink-0 select-none dark:hidden"
            />
            <Image
              src="/logo_white.svg"
              alt=""
              width={36}
              height={36}
              draggable={false}
              unoptimized
              className="hidden size-9 shrink-0 select-none dark:block"
            />
          </>
        )}
        <div className="min-w-0">
          <div
            className={cn(
              "font-black uppercase tracking-tight text-[var(--receipt-paper-fg-strong)]",
              isExport ? "text-[28px]" : "text-base",
            )}
          >
            Token Arena
          </div>
          <div
            className={cn(
              "mt-1 font-semibold uppercase tracking-[0.14em] text-[var(--receipt-paper-fg-soft)]",
              isExport ? "text-[14px]" : "text-[10px]",
            )}
          >
            {t("card.receiptHeader")} · {t("card.receiptOrderNo", { year })}
          </div>
        </div>
      </div>

      <div className="shrink-0" title={qrValue}>
        <QRCode
          value={qrValue}
          size={isExport ? 72 : 44}
          fgColor="currentColor"
          bgColor="transparent"
          className="text-[var(--receipt-paper-fg-strong)]"
          style={{ display: "block" }}
        />
      </div>
    </div>
  );
}

function ReceiptCardTemplate({
  summary,
  theme,
  privacy,
  locale,
  appOrigin,
  isExport,
  className,
  t,
}: {
  summary: AnnualSummaryData;
  theme: AnnualCardTheme;
  privacy: AnnualCardPrivacy;
  locale: AppLocale;
  appOrigin?: string;
  isExport: boolean;
  className?: string;
  t: TranslationFn;
}) {
  const displayUser = getDisplayUser(summary, privacy, t);
  const siteOrigin = resolveAnnualOrigin(appOrigin);
  const qrValue = privacy.hideUsername
    ? siteOrigin
    : buildAnnualPublicUrl({
        locale,
        username: summary.user.username,
        year: summary.year,
        theme,
        appOrigin: siteOrigin,
      });

  const tornClipPath = isExport
    ? buildAnnualReceiptClipPath(58, 0.85)
    : buildAnnualReceiptClipPath(46, 0.92);

  const summaryRows = [
    {
      key: "user",
      label: t("card.annualWrapped", { year: summary.year }),
      value: displayUser,
    },
    {
      key: "days",
      label: t("card.activeDays"),
      value: t("bento.daysUnit", { count: summary.totals.activeDays }),
    },
    {
      key: "streak",
      label: t("card.longestStreak"),
      value: t("bento.daysUnit", { count: summary.streaks.longestStreak }),
    },
    {
      key: "activeTime",
      label: t("card.activeTime"),
      value: formatDuration(summary.totals.totalActiveSeconds, {
        compact: true,
      }),
    },
    {
      key: "sessions",
      label: t("card.sessions"),
      value: summary.totals.totalSessions.toLocaleString(locale),
    },
    {
      key: "peakDay",
      label: t("card.peakDay"),
      value: summary.peakDay ? summary.peakDay.date : t("card.notAvailable"),
    },
  ];

  const modelRows =
    summary.topModels.length > 0
      ? summary.topModels.slice(0, 5).map((item) => ({
          key: `${item.source}:${item.model}`,
          label: item.model,
          value: formatTokenCount(item.totalTokens, locale),
        }))
      : [
          {
            key: "empty-model",
            label: t("card.topModel"),
            value: t("card.notAvailable"),
          },
        ];

  const showCost =
    !privacy.hideCost &&
    summary.totals.estimatedCostUsd !== null &&
    summary.totals.estimatedCostUsd > 0;

  return (
    <div
      data-slot="annual-card"
      data-template="receipt"
      data-theme={theme}
      className={cn(
        "relative flex items-center justify-center text-[var(--receipt-paper-fg-strong)]",
        isExport
          ? "w-[1200px] shrink-0 overflow-visible bg-[#141414] py-16"
          : "w-full max-w-[760px]",
        className,
      )}
    >
      <div
        className={cn(
          "relative bg-[var(--receipt-paper-bg)] font-mono",
          isExport
            ? "w-[640px] px-14 py-12"
            : "w-full max-w-[380px] px-5 py-5 sm:px-6 sm:py-6",
        )}
        style={{
          clipPath: tornClipPath,
          WebkitClipPath: tornClipPath,
        }}
      >
        <ReceiptHeader
          year={summary.year}
          qrValue={qrValue}
          isExport={isExport}
          t={t}
        />

        <div className="my-4 border-t border-dashed border-[var(--receipt-paper-border)]" />

        <div className="space-y-2">
          {summaryRows.map((row) => (
            <ReceiptRow
              key={row.key}
              label={row.label}
              value={row.value}
              isExport={isExport}
            />
          ))}
        </div>

        <div className="my-4 border-t border-dashed border-[var(--receipt-paper-border)]" />

        <div
          className={cn(
            "mb-2 font-semibold uppercase tracking-[0.16em] text-[var(--receipt-paper-fg-soft)]",
            isExport ? "text-[14px]" : "text-[10px]",
          )}
        >
          {t("card.receiptItemModels")}
        </div>
        <div className="space-y-2">
          {modelRows.map((row) => (
            <ReceiptRow
              key={row.key}
              label={row.label}
              value={row.value}
              isExport={isExport}
            />
          ))}
        </div>

        <div className="my-4 border-t border-dashed border-[var(--receipt-paper-border)]" />

        <div
          className={cn(
            "mb-2 font-semibold uppercase tracking-[0.16em] text-[var(--receipt-paper-fg-soft)]",
            isExport ? "text-[14px]" : "text-[10px]",
          )}
        >
          {t("card.receiptItemTotals")}
        </div>
        <div className="space-y-2">
          <ReceiptRow
            label={t("card.totalTokens")}
            value={formatTokenCount(summary.totals.totalTokens, locale)}
            strong
            isExport={isExport}
          />
          {showCost ? (
            <ReceiptRow
              label={t("card.estCost")}
              value={formatUsdAmount(
                summary.totals.estimatedCostUsd ?? 0,
                locale,
                { compact: true },
              )}
              strong
              isExport={isExport}
            />
          ) : null}
          <ReceiptRow
            label={t("card.cacheHit")}
            value={formatPercentage(summary.totals.cacheHitRate, locale)}
            isExport={isExport}
          />
          {summary.ranking.globalRank !== null ? (
            <ReceiptRow
              label={t("card.globalRank")}
              value={`#${summary.ranking.globalRank}`}
              isExport={isExport}
            />
          ) : null}
        </div>

        <div className="my-4 border-t border-dashed border-[var(--receipt-paper-border)]" />

        <div
          className={cn(
            "mb-2 font-semibold uppercase tracking-[0.16em] text-[var(--receipt-paper-fg-soft)]",
            isExport ? "text-[14px]" : "text-[10px]",
          )}
        >
          {t("card.receiptItemPersona")}
        </div>
        <div className="space-y-1.5">
          <ReceiptRow
            label={t(`personas.${summary.persona}.badge`)}
            value={t(`personas.${summary.persona}.title`)}
            strong
            isExport={isExport}
          />
          <ReceiptRow
            label={t("card.chronotype")}
            value={t(`chronotypes.${summary.rhythm.chronotype}.label`)}
            isExport={isExport}
          />
        </div>

        <div className="mt-5">
          <AnnualReceiptBarcode
            value={qrValue}
            isExport={isExport}
            ariaLabel={displayUser}
          />
        </div>

        <div
          className={cn(
            "mt-3 flex items-center justify-between gap-2 uppercase tracking-[0.12em] text-[var(--receipt-paper-fg-soft)]",
            isExport ? "text-[13px]" : "text-[9px]",
          )}
        >
          <span className="truncate">{t("card.receiptFooterNote")}</span>
          <span className="shrink-0">{t("card.scanToVerify")}</span>
        </div>
      </div>
    </div>
  );
}

function TokenMixStrip({
  summary,
  palette,
  locale,
  isExport,
  t,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  locale: AppLocale;
  isExport: boolean;
  t: TranslationFn;
}) {
  const total = Math.max(
    summary.totals.inputTokens +
      summary.totals.outputTokens +
      summary.totals.reasoningTokens +
      summary.totals.cachedTokens +
      summary.totals.cacheCreationTokens,
    1,
  );

  const segments = [
    {
      key: "input",
      label: t("story.scale.inputLabel"),
      share: summary.totals.inputTokens / total,
      color: palette.compositionColors.input,
    },
    {
      key: "output",
      label: t("story.scale.outputLabel"),
      share: summary.totals.outputTokens / total,
      color: palette.compositionColors.output,
    },
    {
      key: "reasoning",
      label: t("story.scale.reasoningLabel"),
      share: summary.totals.reasoningTokens / total,
      color: palette.compositionColors.reasoning,
    },
    {
      key: "cached",
      label: t("story.scale.cachedLabel"),
      share: summary.totals.cachedTokens / total,
      color: palette.compositionColors.cached,
    },
    {
      key: "cacheCreation",
      label: t("story.scale.cacheWriteLabel"),
      share: summary.totals.cacheCreationTokens / total,
      color: palette.compositionColors.cacheCreation,
    },
  ].filter((segment) => segment.share > 0);

  return (
    <div className="space-y-2.5">
      <div
        className={cn("flex w-full overflow-hidden", isExport ? "h-3" : "h-2")}
        style={{ backgroundColor: palette.surface }}
      >
        {segments.map((segment) => (
          <div
            key={segment.key}
            style={{
              width: `${Math.max(segment.share * 100, 3)}%`,
              backgroundColor: segment.color,
            }}
          />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {segments.map((segment) => (
          <div
            key={segment.key}
            className={cn(
              "inline-flex items-center gap-1.5 font-mono tabular-nums",
              isExport ? "text-[14px]" : "text-[10px]",
            )}
            style={{ color: palette.textSecondary }}
          >
            <span
              className="inline-block size-2 shrink-0"
              style={{ backgroundColor: segment.color }}
            />
            <span>{segment.label}</span>
            <span style={{ color: palette.textPrimary }}>
              {formatPercentage(segment.share, locale)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function CardStatBox({
  label,
  value,
  meta,
  palette,
  isExport,
}: {
  label: string;
  value: string;
  meta?: string;
  palette: AnnualThemePalette;
  isExport: boolean;
}) {
  return (
    <div
      className={cn("border font-mono", isExport ? "p-5" : "p-2.5 sm:p-3")}
      style={{
        backgroundColor: palette.surface,
        borderColor: palette.border,
      }}
    >
      <div
        className={cn(
          "uppercase tracking-[0.14em]",
          isExport ? "text-[14px]" : "text-[9px] sm:text-[10px]",
        )}
        style={{ color: palette.textMuted }}
      >
        {label}
      </div>
      <div
        className={cn(
          "mt-1 truncate font-bold tracking-tight tabular-nums",
          isExport ? "text-[30px] leading-tight" : "text-sm sm:text-base",
        )}
        style={{ color: palette.textPrimary }}
      >
        {value}
      </div>
      {meta ? (
        <div
          className={cn(
            "mt-0.5 truncate",
            isExport ? "text-[14px]" : "text-[9px] sm:text-[10px]",
          )}
          style={{ color: palette.textSecondary }}
        >
          {meta}
        </div>
      ) : null}
    </div>
  );
}

function PosterCardTemplate({
  summary,
  palette,
  privacy,
  locale,
  appOrigin,
  isExport,
  className,
  t,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  privacy: AnnualCardPrivacy;
  locale: AppLocale;
  appOrigin?: string;
  isExport: boolean;
  className?: string;
  t: TranslationFn;
}) {
  const displayUser = getDisplayUser(summary, privacy, t);
  const displayCost = getDisplayCost(summary, privacy, locale, t);
  const siteOrigin = resolveAnnualOrigin(appOrigin);
  const qrValue = privacy.hideUsername
    ? siteOrigin
    : buildAnnualPublicUrl({
        locale,
        username: summary.user.username,
        year: summary.year,
        theme: palette.id,
        appOrigin: siteOrigin,
      });

  const topTool = summary.topTools[0];
  const topModel = summary.topModels[0];

  return (
    <div
      data-slot="annual-card"
      data-template="poster"
      data-theme={palette.id}
      className={cn(
        "relative overflow-hidden border font-mono select-none",
        isExport
          ? "h-[1920px] w-[1080px] p-16"
          : "aspect-[9/16] w-full max-w-[390px] p-5 sm:p-6",
        className,
      )}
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
        className="pointer-events-none absolute inset-x-0 top-0 h-1.5"
        style={{ backgroundColor: palette.accent }}
      />

      <div className="relative flex h-full flex-col justify-between gap-4">
        <div className="flex items-center justify-between gap-2">
          <span
            className={cn(
              "font-semibold uppercase tracking-[0.22em]",
              isExport ? "text-[18px]" : "text-[9px] sm:text-[10px]",
            )}
            style={{ color: palette.textSecondary }}
          >
            {t("card.brandHeader", { year: summary.year })}
          </span>
          <span
            className={cn(
              "border px-2.5 py-0.5 font-semibold uppercase tracking-[0.14em]",
              isExport
                ? "px-4 py-1.5 text-[18px]"
                : "text-[9px] sm:text-[10px]",
            )}
            style={{
              backgroundColor: palette.badgeBg,
              borderColor: palette.accentBorder,
              color: palette.badgeText,
            }}
          >
            {summary.ranking.topPercentile !== null
              ? t("card.topPercent", {
                  value: formatTopPercentileValue(
                    summary.ranking.topPercentile,
                  ),
                })
              : t("card.arenaLevel", { level: summary.arena.level })}
          </span>
        </div>

        <div className="space-y-2">
          <div
            className={cn(
              "font-bold uppercase tracking-[0.22em]",
              isExport ? "text-[22px]" : "text-[10px]",
            )}
            style={{ color: palette.accent }}
          >
            {t(`personas.${summary.persona}.badge`)}
          </div>
          <div
            className={cn(
              "font-black tracking-tight tabular-nums leading-none",
              isExport ? "text-[152px]" : "text-5xl sm:text-[56px]",
            )}
          >
            {formatTokenCount(summary.totals.totalTokens, locale)}
          </div>
          <div
            className={cn(
              "uppercase tracking-[0.18em]",
              isExport ? "text-[22px]" : "text-[10px] sm:text-xs",
            )}
            style={{ color: palette.textMuted }}
          >
            {t("card.totalTokens")} · {summary.year}
          </div>
          <div
            className={cn(
              "pt-1 font-bold tracking-tight",
              isExport ? "text-[42px] leading-snug" : "text-lg sm:text-xl",
            )}
          >
            {t(`personas.${summary.persona}.title`)}
          </div>
          <p
            className={cn(
              "line-clamp-2",
              isExport
                ? "text-[22px] leading-relaxed"
                : "text-[11px] leading-snug",
            )}
            style={{ color: palette.textSecondary }}
          >
            {t(`personas.${summary.persona}.tagline`)}
          </p>
        </div>

        <div className={cn("grid grid-cols-2", isExport ? "gap-5" : "gap-2")}>
          <CardStatBox
            label={t("card.activeDays")}
            value={t("bento.daysUnit", { count: summary.totals.activeDays })}
            palette={palette}
            isExport={isExport}
          />
          <CardStatBox
            label={t("card.longestStreak")}
            value={t("bento.daysUnit", {
              count: summary.streaks.longestStreak,
            })}
            palette={palette}
            isExport={isExport}
          />
          <CardStatBox
            label={t("card.activeTime")}
            value={formatDuration(summary.totals.totalActiveSeconds, {
              compact: true,
            })}
            palette={palette}
            isExport={isExport}
          />
          <CardStatBox
            label={t("card.estCost")}
            value={displayCost}
            palette={palette}
            isExport={isExport}
          />
        </div>

        <div
          className={cn("border", isExport ? "p-7" : "p-3")}
          style={{
            backgroundColor: palette.surfaceStrong,
            borderColor: palette.border,
          }}
        >
          <div
            className={cn(
              "mb-2 flex items-center justify-between uppercase tracking-[0.16em]",
              isExport ? "text-[16px]" : "text-[9px]",
            )}
            style={{ color: palette.textMuted }}
          >
            <span>{t("bento.monthlyTitle")}</span>
            <span style={{ color: palette.accent }}>
              {t("card.cacheHit")}{" "}
              {formatPercentage(summary.totals.cacheHitRate, locale)}
            </span>
          </div>
          <div className={isExport ? "h-[240px]" : "h-[96px]"}>
            <AnnualMonthlyChart
              monthly={summary.monthly}
              peakMonth={summary.peakMonth?.month ?? null}
              locale={locale}
              accentColor={palette.accent}
              barBaseColor={palette.border}
              labelColor={palette.textMuted}
              peakLabelColor={palette.textPrimary}
              ariaLabel={t("bento.monthlyTitle")}
              compact
            />
          </div>
        </div>

        <div className={cn("grid grid-cols-2", isExport ? "gap-5" : "gap-2")}>
          <CardStatBox
            label={t("card.topTool")}
            value={topTool?.label ?? t("card.notAvailable")}
            meta={topTool ? formatPercentage(topTool.share, locale) : undefined}
            palette={palette}
            isExport={isExport}
          />
          <CardStatBox
            label={t("card.topModel")}
            value={topModel?.model ?? t("card.notAvailable")}
            meta={
              topModel ? formatPercentage(topModel.share, locale) : undefined
            }
            palette={palette}
            isExport={isExport}
          />
        </div>

        <div
          className={cn(
            "flex items-end justify-between gap-3 border-t",
            isExport ? "pt-8" : "pt-3",
          )}
          style={{ borderColor: palette.border }}
        >
          <div className="min-w-0 space-y-1">
            <div
              className={cn(
                "truncate font-bold",
                isExport ? "text-[26px]" : "text-xs sm:text-sm",
              )}
            >
              {displayUser}
            </div>
            <div
              className={cn(
                "uppercase tracking-[0.16em]",
                isExport ? "text-[16px]" : "text-[9px]",
              )}
              style={{ color: palette.textMuted }}
            >
              {t("card.footerBrand", { year: summary.year })}
            </div>
          </div>

          <div
            className={cn("shrink-0 border p-1.5", isExport ? "p-3" : "p-1")}
            style={{
              backgroundColor: palette.isLight
                ? "#ffffff"
                : "rgba(255,255,255,0.94)",
              borderColor: palette.border,
            }}
          >
            <QRCode
              value={qrValue}
              size={isExport ? 112 : 44}
              fgColor="#111111"
              bgColor="transparent"
              style={{ display: "block" }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

function SpotlightCardTemplate({
  summary,
  palette,
  privacy,
  locale,
  isExport,
  className,
  t,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  privacy: AnnualCardPrivacy;
  locale: AppLocale;
  isExport: boolean;
  className?: string;
  t: TranslationFn;
}) {
  const displayUser = getDisplayUser(summary, privacy, t);
  const displayCost = getDisplayCost(summary, privacy, locale, t);
  const topTool = summary.topTools[0];
  const topModel = summary.topModels[0];

  return (
    <div
      data-slot="annual-card"
      data-template="spotlight"
      data-theme={palette.id}
      className={cn(
        "relative overflow-hidden border font-mono select-none",
        isExport
          ? "h-[900px] w-[1200px] p-12"
          : "aspect-[4/3] w-full max-w-[760px] p-5 sm:p-7",
        className,
      )}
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

      <div className="relative flex h-full flex-col justify-between gap-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className={cn(
                "font-bold uppercase tracking-[0.22em]",
                isExport ? "text-[16px]" : "text-[10px] sm:text-xs",
              )}
              style={{ color: palette.textSecondary }}
            >
              {t("card.brandHeader", { year: summary.year })}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {summary.ranking.topPercentile !== null ? (
              <span
                className={cn(
                  "border px-2.5 py-0.5 font-semibold uppercase tracking-[0.14em]",
                  isExport ? "px-3.5 py-1 text-[15px]" : "text-[10px]",
                )}
                style={{
                  backgroundColor: palette.badgeBg,
                  borderColor: palette.accentBorder,
                  color: palette.badgeText,
                }}
              >
                {t("card.topPercent", {
                  value: formatTopPercentileValue(
                    summary.ranking.topPercentile,
                  ),
                })}
              </span>
            ) : null}
            <span
              className={cn(
                "border px-2.5 py-0.5 uppercase tracking-[0.14em]",
                isExport ? "px-3.5 py-1 text-[15px]" : "text-[10px]",
              )}
              style={{
                backgroundColor: palette.surface,
                borderColor: palette.border,
                color: palette.textSecondary,
              }}
            >
              {t("card.arenaLevel", { level: summary.arena.level })}
            </span>
          </div>
        </div>

        <div
          className={cn(
            "grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[1.12fr_1fr]",
            isExport ? "grid-cols-[1.12fr_1fr] gap-8" : "gap-4 sm:gap-5",
          )}
        >
          <div className="flex flex-col justify-between gap-4">
            <div className="space-y-2">
              <div
                className={cn(
                  "uppercase tracking-[0.2em]",
                  isExport ? "text-[16px]" : "text-[10px]",
                )}
                style={{ color: palette.accent }}
              >
                {t("card.annualWrapped", { year: summary.year })}
              </div>
              <div
                className={cn(
                  "font-black tracking-tight tabular-nums leading-none",
                  isExport ? "text-[104px]" : "text-4xl sm:text-6xl",
                )}
              >
                {formatTokenCount(summary.totals.totalTokens, locale)}
              </div>
              <div
                className={cn(
                  "uppercase tracking-[0.16em]",
                  isExport ? "text-[18px]" : "text-[11px]",
                )}
                style={{ color: palette.textMuted }}
              >
                {t("card.totalTokens")}
              </div>
            </div>

            <div
              className={cn("border", isExport ? "p-6" : "p-3 sm:p-4")}
              style={{
                backgroundColor: palette.surfaceStrong,
                borderColor: palette.border,
              }}
            >
              <div
                className={cn(
                  "font-semibold uppercase tracking-[0.18em]",
                  isExport ? "text-[14px]" : "text-[9px]",
                )}
                style={{ color: palette.accent }}
              >
                {t(`personas.${summary.persona}.badge`)}
              </div>
              <div
                className={cn(
                  "mt-1 font-bold tracking-tight",
                  isExport ? "text-[30px]" : "text-base sm:text-xl",
                )}
              >
                {t(`personas.${summary.persona}.title`)}
              </div>
              <p
                className={cn(
                  "mt-1 line-clamp-2",
                  isExport ? "text-[17px]" : "text-[11px]",
                )}
                style={{ color: palette.textSecondary }}
              >
                {t(`personas.${summary.persona}.tagline`)}
              </p>
            </div>

            <TokenMixStrip
              summary={summary}
              palette={palette}
              locale={locale}
              isExport={isExport}
              t={t}
            />
          </div>

          <div className="flex min-h-0 flex-col justify-between gap-3">
            <div
              className={cn("grid grid-cols-2", isExport ? "gap-4" : "gap-2")}
            >
              <CardStatBox
                label={t("card.activeDays")}
                value={t("bento.daysUnit", {
                  count: summary.totals.activeDays,
                })}
                palette={palette}
                isExport={isExport}
              />
              <CardStatBox
                label={t("card.longestStreak")}
                value={t("bento.daysUnit", {
                  count: summary.streaks.longestStreak,
                })}
                palette={palette}
                isExport={isExport}
              />
              <CardStatBox
                label={t("card.activeTime")}
                value={formatDuration(summary.totals.totalActiveSeconds, {
                  compact: true,
                })}
                palette={palette}
                isExport={isExport}
              />
              <CardStatBox
                label={t("card.estCost")}
                value={displayCost}
                palette={palette}
                isExport={isExport}
              />
            </div>

            <div
              className={cn("flex-1 border", isExport ? "p-5" : "p-2.5 sm:p-3")}
              style={{
                backgroundColor: palette.surfaceStrong,
                borderColor: palette.border,
              }}
            >
              <div
                className={cn(
                  "mb-1 flex items-center justify-between uppercase tracking-[0.14em]",
                  isExport ? "text-[14px]" : "text-[9px]",
                )}
                style={{ color: palette.textMuted }}
              >
                <span>{t("bento.monthlyTitle")}</span>
                <span style={{ color: palette.accent }}>
                  {t("card.reasoning")}{" "}
                  {formatPercentage(summary.totals.reasoningShare, locale)}
                </span>
              </div>
              <div className={isExport ? "h-[168px]" : "h-[96px] sm:h-[116px]"}>
                <AnnualMonthlyChart
                  monthly={summary.monthly}
                  peakMonth={summary.peakMonth?.month ?? null}
                  locale={locale}
                  accentColor={palette.accent}
                  barBaseColor={palette.border}
                  labelColor={palette.textMuted}
                  peakLabelColor={palette.textPrimary}
                  ariaLabel={t("bento.monthlyTitle")}
                  compact
                />
              </div>
            </div>

            <div
              className={cn("grid grid-cols-2", isExport ? "gap-4" : "gap-2")}
            >
              <CardStatBox
                label={t("card.topTool")}
                value={topTool?.label ?? t("card.notAvailable")}
                palette={palette}
                isExport={isExport}
              />
              <CardStatBox
                label={t("card.topModel")}
                value={topModel?.model ?? t("card.notAvailable")}
                palette={palette}
                isExport={isExport}
              />
            </div>
          </div>
        </div>

        <div
          className={cn(
            "flex items-center justify-between gap-3 border-t",
            isExport ? "pt-5 text-[17px]" : "pt-3 text-[10px] sm:text-xs",
          )}
          style={{ borderColor: palette.border }}
        >
          <span className="truncate font-bold">{displayUser}</span>
          <span
            className="shrink-0 uppercase tracking-[0.16em]"
            style={{ color: palette.textMuted }}
          >
            {t("card.footerBrand", { year: summary.year })}
          </span>
        </div>
      </div>
    </div>
  );
}

function PersonaArsenalColumn({
  tools,
  models,
  palette,
  locale,
  isExport,
  t,
}: {
  tools: AnnualSummaryData["topTools"];
  models: AnnualSummaryData["topModels"];
  palette: AnnualThemePalette;
  locale: AppLocale;
  isExport: boolean;
  t: TranslationFn;
}) {
  return (
    <div className="flex flex-col justify-between gap-3">
      <div
        className={cn("border", isExport ? "p-6" : "p-3")}
        style={{
          backgroundColor: palette.surface,
          borderColor: palette.border,
        }}
      >
        <div
          className={cn(
            "mb-2.5 uppercase tracking-[0.16em]",
            isExport ? "text-[14px]" : "text-[9px]",
          )}
          style={{ color: palette.textMuted }}
        >
          {t("card.topTool")}
        </div>
        <div className={cn("space-y-2", isExport && "space-y-3")}>
          {tools.length > 0 ? (
            tools.map((tool) => (
              <div key={tool.source} className="space-y-1">
                <div
                  className={cn(
                    "flex items-center justify-between gap-2 tabular-nums",
                    isExport ? "text-[18px]" : "text-[11px]",
                  )}
                >
                  <span className="truncate font-semibold">{tool.label}</span>
                  <span style={{ color: palette.textSecondary }}>
                    {formatPercentage(tool.share, locale)}
                  </span>
                </div>
                <div
                  className={isExport ? "h-2 w-full" : "h-1.5 w-full"}
                  style={{ backgroundColor: palette.surfaceStrong }}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(tool.share * 100, 6)}%`,
                      backgroundColor: palette.accent,
                    }}
                  />
                </div>
              </div>
            ))
          ) : (
            <div
              className={isExport ? "text-[16px]" : "text-xs"}
              style={{ color: palette.textMuted }}
            >
              {t("card.notAvailable")}
            </div>
          )}
        </div>
      </div>

      <div
        className={cn("border", isExport ? "p-6" : "p-3")}
        style={{
          backgroundColor: palette.surface,
          borderColor: palette.border,
        }}
      >
        <div
          className={cn(
            "mb-2.5 uppercase tracking-[0.16em]",
            isExport ? "text-[14px]" : "text-[9px]",
          )}
          style={{ color: palette.textMuted }}
        >
          {t("card.topModel")}
        </div>
        <div className={cn("space-y-2", isExport && "space-y-3")}>
          {models.length > 0 ? (
            models.map((model) => (
              <div key={`${model.source}:${model.model}`} className="space-y-1">
                <div
                  className={cn(
                    "flex items-center justify-between gap-2 tabular-nums",
                    isExport ? "text-[18px]" : "text-[11px]",
                  )}
                >
                  <span className="truncate font-semibold">{model.model}</span>
                  <span style={{ color: palette.textSecondary }}>
                    {formatTokenCount(model.totalTokens, locale)}
                  </span>
                </div>
                <div
                  className={isExport ? "h-2 w-full" : "h-1.5 w-full"}
                  style={{ backgroundColor: palette.surfaceStrong }}
                >
                  <div
                    className="h-full"
                    style={{
                      width: `${Math.max(model.share * 100, 6)}%`,
                      backgroundColor: palette.accentSecondary,
                    }}
                  />
                </div>
              </div>
            ))
          ) : (
            <div
              className={isExport ? "text-[16px]" : "text-xs"}
              style={{ color: palette.textMuted }}
            >
              {t("card.notAvailable")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function PersonaCardTemplate({
  summary,
  palette,
  privacy,
  locale,
  appOrigin,
  isExport,
  className,
  t,
}: {
  summary: AnnualSummaryData;
  palette: AnnualThemePalette;
  privacy: AnnualCardPrivacy;
  locale: AppLocale;
  appOrigin?: string;
  isExport: boolean;
  className?: string;
  t: TranslationFn;
}) {
  const displayUser = getDisplayUser(summary, privacy, t);
  const siteOrigin = resolveAnnualOrigin(appOrigin);
  const qrValue = privacy.hideUsername
    ? siteOrigin
    : buildAnnualPublicUrl({
        locale,
        username: summary.user.username,
        year: summary.year,
        theme: palette.id,
        appOrigin: siteOrigin,
      });

  const tools = summary.topTools.slice(0, 3);
  const models = summary.topModels.slice(0, 3);

  return (
    <div
      data-slot="annual-card"
      data-template="persona"
      data-theme={palette.id}
      className={cn(
        "relative overflow-hidden border font-mono select-none",
        isExport
          ? "h-[900px] w-[1200px] p-12"
          : "aspect-[4/3] w-full max-w-[760px] p-5 sm:p-7",
        className,
      )}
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
        className="pointer-events-none absolute inset-y-0 left-0 w-1.5"
        style={{ backgroundColor: palette.accent }}
      />

      <div className="relative flex h-full flex-col justify-between gap-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={cn(
                  "border px-2.5 py-0.5 font-bold uppercase tracking-[0.18em]",
                  isExport
                    ? "px-4 py-1 text-[15px]"
                    : "text-[9px] sm:text-[10px]",
                )}
                style={{
                  backgroundColor: palette.badgeBg,
                  borderColor: palette.accentBorder,
                  color: palette.badgeText,
                }}
              >
                {t(`personas.${summary.persona}.badge`)}
              </span>
              <span
                className={cn(
                  "border px-2.5 py-0.5 uppercase tracking-[0.14em]",
                  isExport
                    ? "px-4 py-1 text-[15px]"
                    : "text-[9px] sm:text-[10px]",
                )}
                style={{
                  backgroundColor: palette.surface,
                  borderColor: palette.border,
                  color: palette.textSecondary,
                }}
              >
                {t(`chronotypes.${summary.rhythm.chronotype}.label`)}
              </span>
            </div>
            <div
              className={cn(
                "font-black tracking-tight",
                isExport ? "text-[54px] leading-tight" : "text-2xl sm:text-4xl",
              )}
            >
              {t(`personas.${summary.persona}.title`)}
            </div>
            <p
              className={cn(
                "max-w-2xl line-clamp-2",
                isExport ? "text-[20px]" : "text-[11px] sm:text-xs",
              )}
              style={{ color: palette.textSecondary }}
            >
              {t(`personas.${summary.persona}.tagline`)}
            </p>
          </div>

          <div className="shrink-0 text-right">
            <div
              className={cn(
                "uppercase tracking-[0.18em]",
                isExport ? "text-[14px]" : "text-[9px]",
              )}
              style={{ color: palette.textMuted }}
            >
              {t("card.totalTokens")}
            </div>
            <div
              className={cn(
                "font-black tabular-nums",
                isExport ? "text-[44px]" : "text-xl sm:text-3xl",
              )}
              style={{ color: palette.accent }}
            >
              {formatTokenCount(summary.totals.totalTokens, locale)}
            </div>
          </div>
        </div>

        <div
          className={cn(
            "grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[1.05fr_0.95fr]",
            isExport ? "grid-cols-[1.05fr_0.95fr] gap-8" : "gap-4",
          )}
        >
          <div className="flex flex-col justify-between gap-3">
            <div
              className={cn("border", isExport ? "p-6" : "p-3")}
              style={{
                backgroundColor: palette.surfaceStrong,
                borderColor: palette.border,
              }}
            >
              <div
                className={cn(
                  "mb-2 flex items-center justify-between uppercase tracking-[0.16em]",
                  isExport ? "text-[14px]" : "text-[9px]",
                )}
                style={{ color: palette.textMuted }}
              >
                <span>{t("bento.rhythmTitle")}</span>
                <span style={{ color: palette.accent }}>
                  {summary.rhythm.peakHour !== null
                    ? `${String(summary.rhythm.peakHour).padStart(2, "0")}:00`
                    : t("card.notAvailable")}
                </span>
              </div>
              <div
                className={isExport ? "h-[190px]" : "h-[100px] sm:h-[120px]"}
              >
                <AnnualHourlyChart
                  hourly={summary.rhythm.hourly}
                  peakHour={summary.rhythm.peakHour}
                  accentColor={palette.accent}
                  barBaseColor={palette.border}
                  labelColor={palette.textMuted}
                  peakLabelColor={palette.textPrimary}
                  ariaLabel={t("bento.rhythmTitle")}
                  compact
                />
              </div>
            </div>

            <div
              className={cn("grid grid-cols-3", isExport ? "gap-4" : "gap-2")}
            >
              <CardStatBox
                label={t("card.cacheHit")}
                value={formatPercentage(summary.totals.cacheHitRate, locale)}
                palette={palette}
                isExport={isExport}
              />
              <CardStatBox
                label={t("card.reasoning")}
                value={formatPercentage(summary.totals.reasoningShare, locale)}
                palette={palette}
                isExport={isExport}
              />
              <CardStatBox
                label={t("card.arenaLevel", { level: summary.arena.level })}
                value={String(summary.arena.achievementsUnlockedInYear)}
                meta={t("bento.achievementsUnlocked", {
                  year: summary.year,
                  count: summary.arena.achievementsUnlockedInYear,
                })}
                palette={palette}
                isExport={isExport}
              />
            </div>
          </div>

          <PersonaArsenalColumn
            tools={tools}
            models={models}
            palette={palette}
            locale={locale}
            isExport={isExport}
            t={t}
          />
        </div>

        <div
          className={cn(
            "flex items-center justify-between gap-3 border-t",
            isExport ? "pt-5" : "pt-3",
          )}
          style={{ borderColor: palette.border }}
        >
          <div className="min-w-0">
            <div
              className={cn(
                "truncate font-bold",
                isExport ? "text-[22px]" : "text-xs sm:text-sm",
              )}
            >
              {displayUser}
            </div>
            <div
              className={cn(
                "uppercase tracking-[0.16em]",
                isExport ? "text-[14px]" : "text-[9px]",
              )}
              style={{ color: palette.textMuted }}
            >
              {t("card.footerBrand", { year: summary.year })}
            </div>
          </div>

          <div className="flex items-center gap-3">
            <span
              className={cn(
                "hidden uppercase tracking-[0.14em] sm:inline",
                isExport ? "inline text-[14px]" : "text-[9px]",
              )}
              style={{ color: palette.textMuted }}
            >
              {t("card.scanToVerify")}
            </span>
            <div
              className={cn("shrink-0 border", isExport ? "p-2" : "p-1")}
              style={{
                backgroundColor: palette.isLight
                  ? "#ffffff"
                  : "rgba(255,255,255,0.94)",
                borderColor: palette.border,
              }}
            >
              <QRCode
                value={qrValue}
                size={isExport ? 64 : 34}
                fgColor="#111111"
                bgColor="transparent"
                style={{ display: "block" }}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function AnnualCardCanvas({
  summary,
  template,
  theme,
  privacy,
  locale,
  appOrigin,
  size = "preview",
  className,
  onReady,
}: AnnualCardCanvasProps) {
  const t = useTranslations("annual");
  const palette = getAnnualThemePalette(theme);
  const isExport = size === "export";

  useEffect(() => {
    onReady?.();
  }, [onReady]);

  if (template === "receipt") {
    return (
      <ReceiptCardTemplate
        summary={summary}
        theme={theme}
        privacy={privacy}
        locale={locale}
        appOrigin={appOrigin}
        isExport={isExport}
        className={className}
        t={t}
      />
    );
  }

  if (template === "poster") {
    return (
      <PosterCardTemplate
        summary={summary}
        palette={palette}
        privacy={privacy}
        locale={locale}
        appOrigin={appOrigin}
        isExport={isExport}
        className={className}
        t={t}
      />
    );
  }

  if (template === "persona") {
    return (
      <PersonaCardTemplate
        summary={summary}
        palette={palette}
        privacy={privacy}
        locale={locale}
        appOrigin={appOrigin}
        isExport={isExport}
        className={className}
        t={t}
      />
    );
  }

  return (
    <SpotlightCardTemplate
      summary={summary}
      palette={palette}
      privacy={privacy}
      locale={locale}
      isExport={isExport}
      className={className}
      t={t}
    />
  );
}
