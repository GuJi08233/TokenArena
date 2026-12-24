import { ChartColumn, ChartSpline } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import {
  formatCompactTokens,
  formatExactTokens,
  formatExactUsd,
  formatHeroUsd,
  formatHitRate,
  formatLatencyMs,
  formatTps,
  formatUsd,
} from "../lib/format";
import type { HeroMetric, TrendPoint } from "../types";

export type TrendChartType = "bar" | "area";

const CHART_TYPE_STORAGE_KEY = "tokenarena:trend-chart-type:v1";

interface UsageTrendChartProps {
  points: TrendPoint[];
  isHourly: boolean;
  metric: HeroMetric;
}

function loadChartType(): TrendChartType {
  try {
    const raw = window.localStorage.getItem(CHART_TYPE_STORAGE_KEY);
    if (raw === "bar" || raw === "area") return raw;
  } catch {
    // Ignore storage read errors.
  }
  return "bar";
}

/**
 * cc-switch style dynamic Y-axis floor for cache hit rate:
 * keeps high hit-rate ranges (e.g. 90%–99%) readable instead of flat lines near the top.
 */
export function hitRateAxisFloor(rates: Array<number | null>): number {
  const known = rates.filter((r): r is number => r != null);
  if (known.length === 0) return 0;
  const min = Math.min(...known);
  const padded = min - Math.max((1 - min) / 2, 0.02);
  const floor = Math.floor(padded * 20 + 1e-9) / 20;
  return floor < 0.5 ? 0 : floor;
}

/**
 * Compute Fritsch-Carlson monotone cubic Hermite spline path segments
 * (matches Recharts `type="monotone"` smooth curves without overshooting).
 */
function buildMonotonePath(coords: Array<{ x: number; y: number }>): string {
  if (coords.length === 0) return "";
  if (coords.length === 1) {
    return `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)}`;
  }
  if (coords.length === 2) {
    return `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)} L${coords[1].x.toFixed(1)},${coords[1].y.toFixed(1)}`;
  }

  const n = coords.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dxi = coords[i + 1].x - coords[i].x;
    const dyi = coords[i + 1].y - coords[i].y;
    dx.push(dxi);
    dy.push(dyi);
    slopes.push(dxi === 0 ? 0 : dyi / dxi);
  }

  const tangents = new Array<number>(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];

  for (let i = 1; i < n - 1; i += 1) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      const w1 = 2 * dx[i] + dx[i - 1];
      const w2 = dx[i] + 2 * dx[i - 1];
      tangents[i] = (w1 + w2) / (w1 / slopes[i - 1] + w2 / slopes[i]);
    }
  }

  let d = `M${coords[0].x.toFixed(1)},${coords[0].y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = coords[i];
    const p1 = coords[i + 1];
    const h = dx[i] / 3;
    const cp1x = p0.x + h;
    const cp1y = p0.y + tangents[i] * h;
    const cp2x = p1.x - h;
    const cp2y = p1.y - tangents[i + 1] * h;
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`;
  }
  return d;
}

/** Build closed area SVG path under a monotone curve down to baselineY. */
function buildMonotoneAreaPath(
  coords: Array<{ x: number; y: number }>,
  baselineY: number,
): string {
  if (coords.length < 2) return "";
  const line = buildMonotonePath(coords);
  const last = coords[coords.length - 1];
  const first = coords[0];
  return `${line} L${last.x.toFixed(1)},${baselineY.toFixed(1)} L${first.x.toFixed(1)},${baselineY.toFixed(1)} Z`;
}

/** Build closed stacked band SVG path between topCoords (left->right) and bottomCoords (left->right). */
function buildStackedBandPath(
  topCoords: Array<{ x: number; y: number }>,
  bottomCoords: Array<{ x: number; y: number }>,
): string {
  if (topCoords.length < 2 || bottomCoords.length !== topCoords.length) {
    return "";
  }
  const topLine = buildMonotonePath(topCoords);
  const reversedBottom = [...bottomCoords].reverse();
  const bottomLine = buildMonotonePath(reversedBottom).replace(/^M/, "L");
  return `${topLine} ${bottomLine} Z`;
}

function splitContiguousRuns<T>(
  items: Array<T | null>,
): Array<Array<{ item: T; index: number }>> {
  const runs: Array<Array<{ item: T; index: number }>> = [];
  let current: Array<{ item: T; index: number }> = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item == null) {
      if (current.length > 0) {
        runs.push(current);
        current = [];
      }
    } else {
      current.push({ item, index: i });
    }
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

function niceUpperBound(maxVal: number): number {
  if (!Number.isFinite(maxVal) || maxVal <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(maxVal));
  const scaled = maxVal / exp;
  if (scaled <= 1) return exp;
  if (scaled <= 1.2) return 1.2 * exp;
  if (scaled <= 1.5) return 1.5 * exp;
  if (scaled <= 2) return 2 * exp;
  if (scaled <= 2.5) return 2.5 * exp;
  if (scaled <= 3) return 3 * exp;
  if (scaled <= 4) return 4 * exp;
  if (scaled <= 5) return 5 * exp;
  if (scaled <= 6) return 6 * exp;
  if (scaled <= 8) return 8 * exp;
  return 10 * exp;
}

const TOKEN_SERIES = [
  {
    key: "cached",
    label: "Cached",
    color: "#f59e0b",
    dotClass: "bg-amber-500",
    get: (p: TrendPoint) => p.cachedTokens + p.cacheCreationTokens,
  },
  {
    key: "input",
    label: "Input",
    color: "#10b981",
    dotClass: "bg-emerald-500",
    get: (p: TrendPoint) => p.inputTokens,
  },
  {
    key: "output",
    label: "Output",
    color: "#3b82f6",
    dotClass: "bg-blue-500",
    get: (p: TrendPoint) => p.outputTokens,
  },
  {
    key: "reasoning",
    label: "Reasoning",
    color: "#8b5cf6",
    dotClass: "bg-violet-500",
    get: (p: TrendPoint) => p.reasoningTokens,
  },
] as const;

const COST_SERIES = [
  {
    key: "cached",
    label: "Cached",
    color: "#f59e0b",
    dotClass: "bg-amber-500",
    get: (p: TrendPoint) => p.cacheCostUsd,
  },
  {
    key: "input",
    label: "Input",
    color: "#10b981",
    dotClass: "bg-emerald-500",
    get: (p: TrendPoint) => p.inputCostUsd,
  },
  {
    key: "output",
    label: "Output",
    color: "#3b82f6",
    dotClass: "bg-blue-500",
    get: (p: TrendPoint) => p.outputCostUsd,
  },
  {
    key: "reasoning",
    label: "Reasoning",
    color: "#8b5cf6",
    dotClass: "bg-violet-500",
    get: (p: TrendPoint) => p.reasoningCostUsd,
  },
] as const;

export function UsageTrendChart({
  points,
  isHourly,
  metric,
}: UsageTrendChartProps) {
  const [chartType, setChartType] = useState<TrendChartType>(loadChartType);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const gradientPrefix = useId().replace(/:/g, "");

  useEffect(() => {
    try {
      window.localStorage.setItem(CHART_TYPE_STORAGE_KEY, chartType);
    } catch {
      // Ignore storage write errors.
    }
  }, [chartType]);

  const hovered = hoveredIdx !== null ? (points[hoveredIdx] ?? null) : null;

  const titleByMetric: Record<HeroMetric, string> = {
    tokens: isHourly ? "分时 Token 消耗趋势" : "每日 Token 消耗趋势",
    cost: isHourly ? "分时预估花费趋势 (USD)" : "每日预估花费趋势 (USD)",
    requests: isHourly ? "分时请求频次趋势" : "每日请求频次趋势",
    hitRate: isHourly ? "分时缓存命中率走势" : "每日缓存命中率走势",
    speed: isHourly ? "分时生成速率走势 (tok/s)" : "每日生成速率走势 (tok/s)",
    ttft: isHourly ? "分时首字延迟走势 (TTFT)" : "每日首字延迟走势 (TTFT)",
  };

  const accentByMetric: Record<HeroMetric, string> = {
    tokens: "#10b981",
    cost: "#14b8a6",
    requests: "#10b981",
    hitRate: "#10b981",
    speed: "#0ea5e9",
    ttft: "#f59e0b",
  };

  const labelStep =
    points.length <= 8
      ? 1
      : points.length <= 24
        ? 4
        : Math.ceil(points.length / 7);

  const scale = useMemo(() => {
    if (metric === "hitRate") {
      const floor = hitRateAxisFloor(points.map((p) => p.hitRate));
      const mid = (floor + 1) / 2;
      return {
        minY: floor,
        maxY: 1,
        ticks: [1, mid, floor],
        hasAny: points.some((p) => p.hitRate != null),
        formatTick: (v: number) => `${+(v * 100).toFixed(1)}%`,
        getVal: (p: TrendPoint) => p.hitRate,
      };
    }
    if (metric === "speed") {
      const vals = points
        .map((p) => p.medianTps)
        .filter((v): v is number => v != null && v > 0);
      const upper = vals.length > 0 ? niceUpperBound(Math.max(...vals)) : 100;
      return {
        minY: 0,
        maxY: upper,
        ticks: [upper, upper / 2, 0],
        hasAny: vals.length > 0,
        formatTick: (v: number) =>
          v === 0 ? "0" : `${v >= 100 ? Math.round(v) : v.toFixed(0)} t/s`,
        getVal: (p: TrendPoint) => p.medianTps,
      };
    }
    if (metric === "ttft") {
      const vals = points
        .map((p) => p.medianTtftMs)
        .filter((v): v is number => v != null && v >= 0);
      const upper =
        vals.length > 0
          ? niceUpperBound(Math.max(200, Math.max(...vals)))
          : 1000;
      return {
        minY: 0,
        maxY: upper,
        ticks: [upper, upper / 2, 0],
        hasAny: vals.length > 0,
        formatTick: (v: number) => (v === 0 ? "0" : formatLatencyMs(v)),
        getVal: (p: TrendPoint) => p.medianTtftMs,
      };
    }
    if (metric === "requests") {
      const maxReq = Math.max(0, ...points.map((p) => p.requests));
      const upper = niceUpperBound(Math.max(1, maxReq));
      return {
        minY: 0,
        maxY: upper,
        ticks: [upper, upper / 2, 0],
        hasAny: maxReq > 0,
        formatTick: (v: number) =>
          v === 0 ? "0" : formatCompactTokens(Math.round(v)),
        getVal: (p: TrendPoint) => p.requests,
      };
    }
    if (metric === "cost") {
      const maxCost = Math.max(0, ...points.map((p) => p.estimatedCostUsd));
      const upper = maxCost > 0 ? niceUpperBound(maxCost) : 1;
      return {
        minY: 0,
        maxY: upper,
        ticks: [upper, upper / 2, 0],
        hasAny: maxCost > 0,
        formatTick: (v: number) =>
          v === 0 ? "$0" : upper < 0.05 ? `$${v.toFixed(3)}` : formatHeroUsd(v),
        getVal: (p: TrendPoint) => p.estimatedCostUsd,
      };
    }
    const maxTok = Math.max(0, ...points.map((p) => p.totalTokens));
    const upper = niceUpperBound(Math.max(1, maxTok));
    return {
      minY: 0,
      maxY: upper,
      ticks: [upper, upper / 2, 0],
      hasAny: maxTok > 0,
      formatTick: (v: number) => (v === 0 ? "0" : formatCompactTokens(v)),
      getVal: (p: TrendPoint) => p.totalTokens,
    };
  }, [metric, points]);

  const isStackedMetric = metric === "tokens" || metric === "cost";
  const activeStackedSeries = metric === "cost" ? COST_SERIES : TOKEN_SERIES;

  const headerControls = (
    <div className="flex flex-wrap items-center gap-3">
      {isStackedMetric && (
        <div className="flex items-center gap-2.5 text-[11px] text-slate-500 dark:text-slate-400">
          {activeStackedSeries.map((s) => (
            <LegendDot key={s.key} color={s.dotClass} label={s.label} />
          ))}
        </div>
      )}
      {metric === "hitRate" && scale.hasAny && (
        <span className="text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
          Y 轴基线 {Math.round(scale.minY * 100)}% – 100%
        </span>
      )}
      {metric === "speed" && scale.hasAny && (
        <span className="text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
          ≈ 表示日志时间戳估算
        </span>
      )}

      <fieldset
        aria-label="图表样式切换"
        className="m-0 inline-flex items-center rounded-lg border border-slate-200 bg-slate-100/90 p-0.5 dark:border-slate-800 dark:bg-slate-950"
      >
        <button
          type="button"
          aria-pressed={chartType === "bar"}
          onClick={() => setChartType("bar")}
          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
            chartType === "bar"
              ? "bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100"
              : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
          }`}
        >
          <ChartColumn className="h-3 w-3" />
          柱状图
        </button>
        <button
          type="button"
          aria-pressed={chartType === "area"}
          onClick={() => setChartType("area")}
          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
            chartType === "area"
              ? "bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100"
              : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
          }`}
        >
          <ChartSpline className="h-3 w-3" />
          曲线图
        </button>
      </fieldset>
    </div>
  );

  if (points.length === 0 || !scale.hasAny) {
    return (
      <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {titleByMetric[metric]}
          </h3>
          {headerControls}
        </div>
        <div className="mt-2 flex h-44 items-center justify-center rounded-lg border border-dashed border-slate-200 text-xs text-slate-400 dark:border-slate-800 dark:text-slate-500">
          {metric === "speed"
            ? "当前筛选范围内没有满足采样条件的速率数据（需包含耗时且输出达阈值）"
            : metric === "ttft"
              ? "当前筛选范围内暂无记录首字延迟（TTFT）的请求"
              : "当前筛选范围内暂无趋势数据"}
        </div>
      </section>
    );
  }

  const w = 800;
  const h = 160;
  const padX = 12;
  const padTop = 10;
  const padBottom = 6;
  const plotH = h - padTop - padBottom;
  const spanY = Math.max(1e-6, scale.maxY - scale.minY);
  const baselineY = padTop + plotH;
  const accentColor = accentByMetric[metric];

  const xAt = (idx: number) =>
    points.length === 1
      ? w / 2
      : padX + (idx / (points.length - 1)) * (w - padX * 2);

  const yAt = (val: number) => {
    const clamped = Math.max(scale.minY, Math.min(scale.maxY, val));
    return padTop + (1 - (clamped - scale.minY) / spanY) * plotH;
  };

  // Single-series curve points (requests, hitRate, speed, ttft)
  const singleCoords: Array<{ x: number; y: number; val: number } | null> =
    points.map((pt, idx) => {
      const val = scale.getVal(pt);
      if (val == null) return null;
      return { x: xAt(idx), y: yAt(val), val };
    });
  const singleRuns = splitContiguousRuns(singleCoords);

  // Stacked token/cost area bands (bottom-to-top: cached -> input -> output -> reasoning)
  const stackedBands =
    isStackedMetric && chartType === "area"
      ? (() => {
          const prevCumulative = new Array<number>(points.length).fill(0);
          return activeStackedSeries.map((series) => {
            const bottomCoords = points.map((_, idx) => ({
              x: xAt(idx),
              y: yAt(prevCumulative[idx]),
            }));
            const nextCumulative = points.map(
              (pt, idx) => prevCumulative[idx] + series.get(pt),
            );
            const topCoords = points.map((_, idx) => ({
              x: xAt(idx),
              y: yAt(nextCumulative[idx]),
            }));
            const hasValues = points.some((pt) => series.get(pt) > 0);
            for (let i = 0; i < points.length; i += 1) {
              prevCumulative[i] = nextCumulative[i];
            }
            return {
              ...series,
              hasValues,
              topCoords,
              bottomCoords,
              bandPath: buildStackedBandPath(topCoords, bottomCoords),
              linePath: buildMonotonePath(topCoords),
            };
          });
        })()
      : [];

  const tooltipLeftPct =
    hoveredIdx != null && hoveredIdx < points.length
      ? chartType === "area"
        ? (xAt(hoveredIdx) / w) * 100
        : points.length === 1
          ? 50
          : ((hoveredIdx + 0.5) / points.length) * 100
      : 50;
  const alignTooltipRight = tooltipLeftPct > 68;
  const alignTooltipLeft = tooltipLeftPct < 32;

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            {titleByMetric[metric]}
          </h3>
          <span className="text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
            峰值 {scale.formatTick(scale.maxY)}
          </span>
        </div>
        {headerControls}
      </div>

      <div className="flex items-stretch gap-2">
        {/* Left Y-axis ticks (cc-switch style 3 ticks) */}
        <div className="flex w-12 shrink-0 flex-col justify-between pt-1 pb-5 text-right text-[10px] tabular-nums text-slate-400 dark:text-slate-500">
          {scale.ticks.map((tick) => (
            <span key={tick} className="leading-none">
              {scale.formatTick(tick)}
            </span>
          ))}
        </div>

        {/* Main plot area + X labels */}
        <div className="min-w-0 flex-1">
          <div className="relative h-40 w-full">
            {chartType === "bar" ? (
              <>
                {/* Background gridlines for bar chart */}
                <div className="pointer-events-none absolute inset-0 flex flex-col justify-between py-[6px]">
                  {[0, 1, 2].map((idx) => (
                    <div
                      key={idx}
                      className="w-full border-t border-dashed border-slate-200/80 dark:border-slate-800/90"
                    />
                  ))}
                </div>

                <div className="relative flex h-full items-end gap-1 pt-[10px] pb-[6px]">
                  {points.map((point, index) => {
                    const val = scale.getVal(point);
                    const ratio =
                      val == null
                        ? 0
                        : Math.max(0, Math.min(1, (val - scale.minY) / spanY));
                    const heightPct =
                      val != null && ratio > 0 ? Math.max(3, ratio * 100) : 0;
                    const isHovered = hoveredIdx === index;
                    const isDimmed = hoveredIdx !== null && !isHovered;

                    return (
                      <button
                        key={point.key}
                        type="button"
                        aria-label={`${point.key}: ${val ?? "无数据"}`}
                        onMouseEnter={() => setHoveredIdx(index)}
                        onMouseLeave={() => setHoveredIdx(null)}
                        onFocus={() => setHoveredIdx(index)}
                        onBlur={() => setHoveredIdx(null)}
                        className={`flex h-full flex-1 flex-col items-center justify-end rounded-t-sm border-0 p-0 transition-colors focus:outline-none ${
                          isHovered
                            ? "bg-slate-100/80 dark:bg-slate-800/50"
                            : "bg-transparent"
                        }`}
                      >
                        <div className="flex h-full w-full items-end justify-center px-[1px]">
                          {heightPct > 0 ? (
                            metric === "tokens" ? (
                              <TokenStackedBar
                                point={point}
                                heightPct={heightPct}
                                dimmed={isDimmed}
                              />
                            ) : metric === "cost" ? (
                              <CostStackedBar
                                point={point}
                                heightPct={heightPct}
                                dimmed={isDimmed}
                              />
                            ) : (
                              <div
                                style={{
                                  height: `${heightPct}%`,
                                  backgroundColor: accentColor,
                                }}
                                className={`w-full max-w-8 rounded-t-[3px] transition-opacity ${
                                  isDimmed ? "opacity-45" : "opacity-100"
                                }`}
                              />
                            )
                          ) : (
                            <div className="h-[2px] w-full max-w-8 rounded-full bg-slate-200/80 dark:bg-slate-800" />
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </>
            ) : (
              <>
                <svg
                  viewBox={`0 0 ${w} ${h}`}
                  preserveAspectRatio="none"
                  className="h-full w-full overflow-visible"
                >
                  <title>{titleByMetric[metric]}</title>
                  <defs>
                    <linearGradient
                      id={`${gradientPrefix}-single`}
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="0%"
                        stopColor={accentColor}
                        stopOpacity="0.24"
                      />
                      <stop
                        offset="100%"
                        stopColor={accentColor}
                        stopOpacity="0.02"
                      />
                    </linearGradient>
                  </defs>

                  {[0, 0.5, 1].map((t) => {
                    const y = padTop + t * plotH;
                    return (
                      <line
                        key={t}
                        x1={0}
                        x2={w}
                        y1={y}
                        y2={y}
                        stroke="currentColor"
                        className="text-slate-200 dark:text-slate-800"
                        strokeDasharray="3 3"
                        strokeWidth="1"
                        vectorEffect="non-scaling-stroke"
                      />
                    );
                  })}

                  {isStackedMetric
                    ? stackedBands.map((band) =>
                        band.hasValues ? (
                          <g key={band.key}>
                            {band.bandPath && (
                              <path
                                d={band.bandPath}
                                fill={band.color}
                                fillOpacity={0.28}
                              />
                            )}
                            {band.linePath && (
                              <path
                                d={band.linePath}
                                fill="none"
                                stroke={band.color}
                                strokeWidth="1.75"
                                strokeLinejoin="round"
                                strokeLinecap="round"
                                vectorEffect="non-scaling-stroke"
                              />
                            )}
                          </g>
                        ) : null,
                      )
                    : singleRuns.map((run) => {
                        const coords = run.map((r) => r.item);
                        const areaD = buildMonotoneAreaPath(coords, baselineY);
                        const lineD = buildMonotonePath(coords);
                        const runKey = `${run[0].index}-${run[run.length - 1].index}`;
                        return (
                          <g key={runKey}>
                            {areaD && (
                              <path
                                d={areaD}
                                fill={`url(#${gradientPrefix}-single)`}
                              />
                            )}
                            {lineD && (
                              <path
                                d={lineD}
                                fill="none"
                                stroke={accentColor}
                                strokeWidth="2.25"
                                strokeLinejoin="round"
                                strokeLinecap="round"
                                vectorEffect="non-scaling-stroke"
                              />
                            )}
                          </g>
                        );
                      })}

                  {hoveredIdx != null && hoveredIdx < points.length && (
                    <line
                      x1={xAt(hoveredIdx)}
                      x2={xAt(hoveredIdx)}
                      y1={padTop}
                      y2={baselineY}
                      stroke="currentColor"
                      className="text-slate-400 dark:text-slate-500"
                      strokeDasharray="3 3"
                      strokeWidth="1"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </svg>

                {/* Crisp circular dots for isolated single points (HTML overlay avoids SVG non-uniform scaling distortion) */}
                {isStackedMetric
                  ? points.length === 1 &&
                    stackedBands.map((band) => {
                      if (!band.hasValues || band.topCoords.length !== 1) {
                        return null;
                      }
                      const coord = band.topCoords[0];
                      return (
                        <span
                          key={`pt-${band.key}`}
                          aria-hidden="true"
                          style={{
                            left: `${(coord.x / w) * 100}%`,
                            top: `${(coord.y / h) * 100}%`,
                            backgroundColor: band.color,
                          }}
                          className="pointer-events-none absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
                        />
                      );
                    })
                  : singleRuns.map((run) => {
                      if (run.length !== 1) return null;
                      const coord = run[0].item;
                      return (
                        <span
                          key={`pt-${run[0].index}`}
                          aria-hidden="true"
                          style={{
                            left: `${(coord.x / w) * 100}%`,
                            top: `${(coord.y / h) * 100}%`,
                            backgroundColor: accentColor,
                          }}
                          className="pointer-events-none absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full"
                        />
                      );
                    })}

                {/* Crisp circular hover dot (HTML overlay prevents SVG non-uniform scaling distortion) */}
                {hoveredIdx != null &&
                  hoveredIdx < points.length &&
                  (() => {
                    const pt = points[hoveredIdx];
                    const val = pt ? scale.getVal(pt) : null;
                    if (val == null) return null;
                    const leftPct = (xAt(hoveredIdx) / w) * 100;
                    const topPct = (yAt(val) / h) * 100;
                    return (
                      <span
                        aria-hidden="true"
                        style={{
                          left: `${leftPct}%`,
                          top: `${topPct}%`,
                          backgroundColor: accentColor,
                        }}
                        className="pointer-events-none absolute h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-white dark:ring-slate-900"
                      />
                    );
                  })()}

                {/* Full-height hover hit columns aligned to exact Voronoi midpoints of xAt(i) */}
                <div className="absolute inset-0">
                  {points.map((pt, i) => {
                    const leftX =
                      points.length === 1 || i === 0
                        ? 0
                        : (xAt(i - 1) + xAt(i)) / 2;
                    const rightX =
                      points.length === 1 || i === points.length - 1
                        ? w
                        : (xAt(i) + xAt(i + 1)) / 2;
                    return (
                      <button
                        key={pt.key}
                        type="button"
                        aria-label={`${pt.key}: ${scale.getVal(pt) ?? "无数据"}`}
                        style={{
                          left: `${(leftX / w) * 100}%`,
                          width: `${((rightX - leftX) / w) * 100}%`,
                        }}
                        onMouseEnter={() => setHoveredIdx(i)}
                        onMouseLeave={() => setHoveredIdx(null)}
                        onFocus={() => setHoveredIdx(i)}
                        onBlur={() => setHoveredIdx(null)}
                        className="absolute inset-y-0 border-0 bg-transparent p-0 focus:outline-none"
                      />
                    );
                  })}
                </div>
              </>
            )}

            {/* Floating cc-switch style tooltip card */}
            {hovered && (
              <div
                style={{
                  left: `${Math.max(4, Math.min(96, tooltipLeftPct))}%`,
                }}
                className={`pointer-events-none absolute top-1 z-20 min-w-48 rounded-lg border border-slate-200 bg-white/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs dark:border-slate-700 dark:bg-slate-900/95 ${
                  alignTooltipRight
                    ? "-translate-x-full"
                    : alignTooltipLeft
                      ? "translate-x-0"
                      : "-translate-x-1/2"
                }`}
              >
                <div className="mb-1.5 border-b border-slate-100 pb-1 font-semibold tabular-nums text-slate-900 dark:border-slate-800 dark:text-slate-100">
                  {hovered.key}
                </div>
                <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 tabular-nums">
                  <span className="text-slate-500 dark:text-slate-400">
                    总 Tokens
                  </span>
                  <span className="text-right font-semibold text-emerald-600 dark:text-emerald-400">
                    {formatCompactTokens(hovered.totalTokens)} (
                    {formatExactTokens(hovered.totalTokens)})
                  </span>

                  <span className="text-slate-500 dark:text-slate-400">
                    预估花费
                  </span>
                  <span className="text-right font-semibold text-teal-600 dark:text-teal-400">
                    {formatUsd(hovered.estimatedCostUsd)}
                    {hovered.estimatedCostUsd > 0 && (
                      <span className="ml-1 text-[10px] font-normal text-slate-400">
                        ({formatExactUsd(hovered.estimatedCostUsd)})
                      </span>
                    )}
                  </span>

                  <span className="text-slate-500 dark:text-slate-400">
                    请求数
                  </span>
                  <span className="text-right text-slate-800 dark:text-slate-200">
                    {hovered.requests.toLocaleString("en-US")}
                  </span>

                  <span className="text-slate-500 dark:text-slate-400">
                    缓存命中率
                  </span>
                  <span className="text-right text-slate-800 dark:text-slate-200">
                    {formatHitRate(hovered.hitRate)}
                  </span>

                  {hovered.medianTps != null && (
                    <>
                      <span className="text-slate-500 dark:text-slate-400">
                        中位速率
                      </span>
                      <span className="text-right font-medium text-sky-600 dark:text-sky-400">
                        {formatTps(hovered.medianTps, hovered.speedIsEstimated)}
                        <span className="ml-1 text-[10px] text-slate-400">
                          ({hovered.speedSampleCount})
                        </span>
                      </span>
                    </>
                  )}

                  {hovered.medianTtftMs != null && (
                    <>
                      <span className="text-slate-500 dark:text-slate-400">
                        中位首字
                      </span>
                      <span className="text-right font-medium text-amber-600 dark:text-amber-400">
                        {formatLatencyMs(
                          hovered.medianTtftMs,
                          hovered.ttftIsEstimated,
                        )}
                      </span>
                    </>
                  )}

                  {hovered.avgDurationMs != null && (
                    <>
                      <span className="text-slate-500 dark:text-slate-400">
                        平均耗时
                      </span>
                      <span className="text-right text-slate-700 dark:text-slate-300">
                        {formatLatencyMs(hovered.avgDurationMs)}
                      </span>
                    </>
                  )}
                </div>
                {metric === "tokens" && (
                  <div className="mt-1.5 border-t border-slate-100 pt-1 text-[10px] tabular-nums text-slate-400 dark:border-slate-800 dark:text-slate-500">
                    In {formatCompactTokens(hovered.inputTokens)} · Out{" "}
                    {formatCompactTokens(hovered.outputTokens)} · Cache{" "}
                    {formatCompactTokens(
                      hovered.cachedTokens + hovered.cacheCreationTokens,
                    )}
                    {hovered.reasoningTokens > 0
                      ? ` · Reason ${formatCompactTokens(hovered.reasoningTokens)}`
                      : ""}
                  </div>
                )}
                {metric === "cost" && hovered.estimatedCostUsd > 0 && (
                  <div className="mt-1.5 border-t border-slate-100 pt-1 text-[10px] tabular-nums text-slate-400 dark:border-slate-800 dark:text-slate-500">
                    In {formatUsd(hovered.inputCostUsd)} · Out{" "}
                    {formatUsd(hovered.outputCostUsd)} · Cache{" "}
                    {formatUsd(hovered.cacheCostUsd)}
                    {hovered.reasoningCostUsd > 0
                      ? ` · Reason ${formatUsd(hovered.reasoningCostUsd)}`
                      : ""}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="mt-1.5 flex items-center gap-1">
            {points.map((point, index) => {
              const showLabel =
                index === 0 ||
                index === points.length - 1 ||
                index % labelStep === 0;
              return (
                <div
                  key={`${point.key}-lbl`}
                  className="flex-1 truncate text-center text-[10px] tabular-nums text-slate-400 dark:text-slate-500"
                >
                  {showLabel ? point.label : ""}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  return (
    <span className="flex items-center gap-1">
      <span className={`h-2 w-2 rounded-xs ${color}`} />
      {label}
    </span>
  );
}

function TokenStackedBar({
  point,
  heightPct,
  dimmed,
}: {
  point: TrendPoint;
  heightPct: number;
  dimmed: boolean;
}) {
  const cachedSum = point.cachedTokens + point.cacheCreationTokens;
  const denom =
    point.inputTokens +
      point.outputTokens +
      cachedSum +
      point.reasoningTokens || 1;
  return (
    <div
      style={{ height: `${heightPct}%` }}
      className={`flex w-full max-w-8 flex-col-reverse overflow-hidden rounded-t-[3px] transition-opacity ${
        dimmed ? "opacity-45" : "opacity-100"
      }`}
    >
      {cachedSum > 0 && (
        <div
          style={{ height: `${(cachedSum / denom) * 100}%` }}
          className="w-full bg-amber-500"
        />
      )}
      {point.inputTokens > 0 && (
        <div
          style={{ height: `${(point.inputTokens / denom) * 100}%` }}
          className="w-full bg-emerald-500"
        />
      )}
      {point.outputTokens > 0 && (
        <div
          style={{ height: `${(point.outputTokens / denom) * 100}%` }}
          className="w-full bg-blue-500"
        />
      )}
      {point.reasoningTokens > 0 && (
        <div
          style={{ height: `${(point.reasoningTokens / denom) * 100}%` }}
          className="w-full bg-violet-500"
        />
      )}
    </div>
  );
}

function CostStackedBar({
  point,
  heightPct,
  dimmed,
}: {
  point: TrendPoint;
  heightPct: number;
  dimmed: boolean;
}) {
  const denom =
    point.inputCostUsd +
      point.outputCostUsd +
      point.cacheCostUsd +
      point.reasoningCostUsd || 1;
  return (
    <div
      style={{ height: `${heightPct}%` }}
      className={`flex w-full max-w-8 flex-col-reverse overflow-hidden rounded-t-[3px] transition-opacity ${
        dimmed ? "opacity-45" : "opacity-100"
      }`}
    >
      {point.cacheCostUsd > 0 && (
        <div
          style={{ height: `${(point.cacheCostUsd / denom) * 100}%` }}
          className="w-full bg-amber-500"
        />
      )}
      {point.inputCostUsd > 0 && (
        <div
          style={{ height: `${(point.inputCostUsd / denom) * 100}%` }}
          className="w-full bg-emerald-500"
        />
      )}
      {point.outputCostUsd > 0 && (
        <div
          style={{ height: `${(point.outputCostUsd / denom) * 100}%` }}
          className="w-full bg-blue-500"
        />
      )}
      {point.reasoningCostUsd > 0 && (
        <div
          style={{ height: `${(point.reasoningCostUsd / denom) * 100}%` }}
          className="w-full bg-violet-500"
        />
      )}
    </div>
  );
}
