"use client";

import { useMemo } from "react";
import type {
  AnnualHeatmapLevel,
  AnnualSummaryHeatmapDay,
  AnnualSummaryHourlyBucket,
  AnnualSummaryMonthItem,
} from "@/lib/annual/types";
import { createFormatterCache } from "@/lib/bounded-map";
import { formatTokenCount } from "@/lib/usage/format";
import { cn } from "@/lib/utils";

const shortMonthFormatterCache = createFormatterCache<Intl.DateTimeFormat>();

function getMonthShortLabel(month: number, locale: string, compact: boolean) {
  if (compact) {
    return locale.startsWith("zh") ? `${month}月` : String(month);
  }

  let formatter = shortMonthFormatterCache.get(locale);
  if (!formatter) {
    formatter = Intl.DateTimeFormat(locale, {
      month: "short",
      timeZone: "UTC",
    });
    shortMonthFormatterCache.set(locale, formatter);
  }

  return formatter.format(new Date(Date.UTC(2026, month - 1, 1)));
}

export interface AnnualMonthlyChartProps {
  monthly: AnnualSummaryMonthItem[];
  peakMonth: number | null;
  locale: string;
  accentColor: string;
  barBaseColor?: string;
  labelColor?: string;
  peakLabelColor?: string;
  ariaLabel: string;
  compact?: boolean;
  className?: string;
}

export function AnnualMonthlyChart({
  monthly,
  peakMonth,
  locale,
  accentColor,
  barBaseColor = "rgba(255,255,255,0.22)",
  labelColor = "rgba(255,255,255,0.62)",
  peakLabelColor,
  ariaLabel,
  compact = false,
  className,
}: AnnualMonthlyChartProps) {
  const normalized = useMemo(() => {
    const byMonth = new Map(monthly.map((item) => [item.month, item]));
    return Array.from({ length: 12 }, (_, idx) => {
      const month = idx + 1;
      return (
        byMonth.get(month) ?? {
          month,
          totalTokens: 0,
          activeDays: 0,
          activeSeconds: 0,
          estimatedCostUsd: null,
        }
      );
    });
  }, [monthly]);

  const maxTokens = Math.max(...normalized.map((item) => item.totalTokens), 1);

  const viewWidth = 480;
  const viewHeight = compact ? 132 : 164;
  const topPad = compact ? 22 : 28;
  const bottomPad = compact ? 22 : 26;
  const chartHeight = viewHeight - topPad - bottomPad;
  const slotWidth = viewWidth / 12;
  const barWidth = Math.max(12, slotWidth - 10);

  return (
    <svg
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      role="img"
      aria-label={ariaLabel}
      className={cn("h-full w-full overflow-visible", className)}
      preserveAspectRatio="xMidYMid meet"
    >
      <line
        x1={0}
        y1={topPad + chartHeight}
        x2={viewWidth}
        y2={topPad + chartHeight}
        stroke={barBaseColor}
        strokeOpacity={0.6}
        strokeWidth={1}
      />

      {normalized.map((item) => {
        const slotIndex = item.month - 1;
        const x = slotIndex * slotWidth + (slotWidth - barWidth) / 2;
        const ratio = item.totalTokens > 0 ? item.totalTokens / maxTokens : 0;
        const barHeight =
          item.totalTokens > 0
            ? Math.max(6, Math.round(ratio * chartHeight))
            : 3;
        const y = topPad + chartHeight - barHeight;
        const isPeak = peakMonth === item.month && item.totalTokens > 0;
        const label = getMonthShortLabel(item.month, locale, compact);

        return (
          <g key={`month-${item.month}`}>
            <title>
              {`${label}: ${formatTokenCount(item.totalTokens, locale)}`}
            </title>
            <rect
              x={x}
              y={y}
              width={barWidth}
              height={barHeight}
              fill={isPeak ? accentColor : barBaseColor}
              fillOpacity={item.totalTokens > 0 ? (isPeak ? 1 : 0.72) : 0.28}
            />
            {isPeak ? (
              <>
                <rect
                  x={x}
                  y={Math.max(topPad - 4, y - 3)}
                  width={barWidth}
                  height={2}
                  fill={peakLabelColor ?? accentColor}
                />
                <text
                  x={x + barWidth / 2}
                  y={Math.max(12, y - 8)}
                  textAnchor="middle"
                  fill={peakLabelColor ?? accentColor}
                  fontSize={compact ? 10 : 11}
                  fontWeight={700}
                  fontFamily="var(--font-mono), ui-monospace, monospace"
                >
                  {formatTokenCount(item.totalTokens, locale)}
                </text>
              </>
            ) : null}
            <text
              x={x + barWidth / 2}
              y={viewHeight - 6}
              textAnchor="middle"
              fill={isPeak ? (peakLabelColor ?? accentColor) : labelColor}
              fontSize={compact ? 9.5 : 10.5}
              fontWeight={isPeak ? 700 : 500}
              fontFamily="var(--font-mono), ui-monospace, monospace"
            >
              {label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

export interface AnnualHourlyChartProps {
  hourly: AnnualSummaryHourlyBucket[];
  peakHour: number | null;
  accentColor: string;
  barBaseColor?: string;
  labelColor?: string;
  peakLabelColor?: string;
  ariaLabel: string;
  compact?: boolean;
  className?: string;
}

function formatHourTick(hour: number) {
  return `${String(hour).padStart(2, "0")}:00`;
}

export function AnnualHourlyChart({
  hourly,
  peakHour,
  accentColor,
  barBaseColor = "rgba(255,255,255,0.22)",
  labelColor = "rgba(255,255,255,0.60)",
  peakLabelColor,
  ariaLabel,
  compact = false,
  className,
}: AnnualHourlyChartProps) {
  const normalized = useMemo(() => {
    const byHour = new Map(hourly.map((bucket) => [bucket.hour, bucket]));
    return Array.from({ length: 24 }, (_, hour) => {
      return byHour.get(hour) ?? { hour, totalTokens: 0 };
    });
  }, [hourly]);

  const maxTokens = Math.max(
    ...normalized.map((bucket) => bucket.totalTokens),
    1,
  );

  const viewWidth = 480;
  const viewHeight = compact ? 116 : 144;
  const topPad = compact ? 20 : 26;
  const bottomPad = 22;
  const chartHeight = viewHeight - topPad - bottomPad;
  const slotWidth = viewWidth / 24;
  const barWidth = Math.max(8, slotWidth - 6);

  const linePoints = normalized
    .map((bucket) => {
      const cx = bucket.hour * slotWidth + slotWidth / 2;
      const ratio = bucket.totalTokens > 0 ? bucket.totalTokens / maxTokens : 0;
      const cy = topPad + chartHeight - ratio * chartHeight;
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    })
    .join(" ");

  const axisHours = [0, 6, 12, 18, 23];

  return (
    <svg
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      role="img"
      aria-label={ariaLabel}
      className={cn("h-full w-full overflow-visible", className)}
      preserveAspectRatio="xMidYMid meet"
    >
      <line
        x1={0}
        y1={topPad + chartHeight}
        x2={viewWidth}
        y2={topPad + chartHeight}
        stroke={barBaseColor}
        strokeOpacity={0.55}
        strokeWidth={1}
      />

      {normalized.map((bucket) => {
        const x = bucket.hour * slotWidth + (slotWidth - barWidth) / 2;
        const ratio =
          bucket.totalTokens > 0 ? bucket.totalTokens / maxTokens : 0;
        const barHeight =
          bucket.totalTokens > 0
            ? Math.max(4, Math.round(ratio * chartHeight))
            : 2;
        const y = topPad + chartHeight - barHeight;
        const isPeak = peakHour === bucket.hour && bucket.totalTokens > 0;

        return (
          <g key={`hour-${bucket.hour}`}>
            <title>
              {`${formatHourTick(bucket.hour)}: ${formatTokenCount(bucket.totalTokens)}`}
            </title>
            <rect
              x={x}
              y={y}
              width={barWidth}
              height={barHeight}
              fill={isPeak ? accentColor : barBaseColor}
              fillOpacity={bucket.totalTokens > 0 ? (isPeak ? 1 : 0.62) : 0.25}
            />
            {isPeak ? (
              <text
                x={Math.min(viewWidth - 22, Math.max(22, x + barWidth / 2))}
                y={Math.max(12, y - 7)}
                textAnchor="middle"
                fill={peakLabelColor ?? accentColor}
                fontSize={10.5}
                fontWeight={700}
                fontFamily="var(--font-mono), ui-monospace, monospace"
              >
                {formatHourTick(bucket.hour)}
              </text>
            ) : null}
          </g>
        );
      })}

      <polyline
        fill="none"
        stroke={accentColor}
        strokeOpacity={0.75}
        strokeWidth={1.6}
        points={linePoints}
      />

      {axisHours.map((hour) => {
        const x = hour * slotWidth + slotWidth / 2;
        const anchor = hour === 0 ? "start" : hour === 23 ? "end" : "middle";
        return (
          <text
            key={`tick-${hour}`}
            x={hour === 0 ? 0 : hour === 23 ? viewWidth : x}
            y={viewHeight - 5}
            textAnchor={anchor}
            fill={labelColor}
            fontSize={10}
            fontFamily="var(--font-mono), ui-monospace, monospace"
          >
            {`${String(hour).padStart(2, "0")}h`}
          </text>
        );
      })}
    </svg>
  );
}

export interface AnnualMiniHeatmapProps {
  year: number;
  days: AnnualSummaryHeatmapDay[];
  levels: readonly [string, string, string, string, string];
  borderColor?: string;
  ariaLabel: string;
  className?: string;
}

interface HeatmapGridCell {
  date: string;
  weekIndex: number;
  dayOfWeek: number;
  level: AnnualHeatmapLevel;
  totalTokens: number;
}

function buildAnnualHeatmapCells(
  year: number,
  days: AnnualSummaryHeatmapDay[],
): { cells: HeatmapGridCell[]; weekCount: number } {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const start = new Date(Date.UTC(year, 0, 1));
  const end = new Date(Date.UTC(year, 11, 31));
  const leadingOffset = start.getUTCDay();

  const cells: HeatmapGridCell[] = [];
  let cursor = new Date(start.getTime());
  let dayIndex = 0;

  while (cursor <= end) {
    const yyyy = cursor.getUTCFullYear();
    const mm = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(cursor.getUTCDate()).padStart(2, "0");
    const dateKey = `${yyyy}-${mm}-${dd}`;
    const entry = byDate.get(dateKey);
    const absoluteSlot = leadingOffset + dayIndex;

    cells.push({
      date: dateKey,
      weekIndex: Math.floor(absoluteSlot / 7),
      dayOfWeek: absoluteSlot % 7,
      level: entry?.level ?? 0,
      totalTokens: entry?.totalTokens ?? 0,
    });

    cursor = new Date(cursor.getTime() + 86_400_000);
    dayIndex += 1;
  }

  const weekCount =
    cells.length > 0 ? cells[cells.length - 1].weekIndex + 1 : 53;

  return { cells, weekCount };
}

export function AnnualMiniHeatmap({
  year,
  days,
  levels,
  borderColor = "rgba(255,255,255,0.06)",
  ariaLabel,
  className,
}: AnnualMiniHeatmapProps) {
  const { cells, weekCount } = useMemo(
    () => buildAnnualHeatmapCells(year, days),
    [year, days],
  );

  const cellSize = 8;
  const gap = 2;
  const pitch = cellSize + gap;
  const viewWidth = weekCount * pitch - gap;
  const viewHeight = 7 * pitch - gap;

  return (
    <svg
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      role="img"
      aria-label={ariaLabel}
      className={cn("h-auto w-full", className)}
      preserveAspectRatio="xMidYMid meet"
    >
      {cells.map((cell) => (
        <rect
          key={cell.date}
          x={cell.weekIndex * pitch}
          y={cell.dayOfWeek * pitch}
          width={cellSize}
          height={cellSize}
          fill={levels[cell.level]}
          stroke={borderColor}
          strokeWidth={0.5}
        >
          <title>{`${cell.date}: ${formatTokenCount(cell.totalTokens)}`}</title>
        </rect>
      ))}
    </svg>
  );
}
