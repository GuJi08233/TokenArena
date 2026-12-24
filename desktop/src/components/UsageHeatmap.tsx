import { AlertCircle, ChevronDown, X } from "lucide-react";
import {
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  formatCompactTokens,
  formatExactTokens,
  formatHeroUsd,
  formatHitRate,
  formatUsd,
} from "../lib/format";
import type { HeatmapDay, HeroMetric, UsageHeatmapResponse } from "../types";

interface UsageHeatmapProps {
  data: UsageHeatmapResponse | null;
  metric: HeroMetric;
  error?: string | null;
  isCustomRange?: boolean;
  onApplyDateRange: (startDate: string, endDate: string) => void;
}

const WEEKDAY_ITEMS = [
  { id: "mon", label: "一" },
  { id: "tue", label: "" },
  { id: "wed", label: "三" },
  { id: "thu", label: "" },
  { id: "fri", label: "五" },
  { id: "sat", label: "" },
  { id: "sun", label: "日" },
];

function parseLocalDate(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function formatYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function metricScore(day: HeatmapDay, metric: HeroMetric): number | null {
  switch (metric) {
    case "cost":
      return day.estimatedCostUsd > 0 ? day.estimatedCostUsd : null;
    case "requests":
      return day.requests > 0 ? day.requests : null;
    case "hitRate":
      return day.hitRate;
    default:
      return day.tokens > 0 ? day.tokens : null;
  }
}

/**
 * cc-switch style quartile thresholds across non-empty days so a single huge peak day
 * never washes out the rest of the year into level 1.
 */
function buildQuartileThresholds(
  values: Array<number | null>,
): [number, number, number] {
  const sorted = values
    .filter((v): v is number => v != null)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return [Infinity, Infinity, Infinity];
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return [at(0.25), at(0.5), at(0.75)];
}

export function UsageHeatmap({
  data,
  metric,
  error = null,
  isCustomRange = false,
  onApplyDateRange,
}: UsageHeatmapProps) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const prevIsCustomRangeRef = useRef(isCustomRange);

  const [collapsed, setCollapsed] = useState(false);
  const [hover, setHover] = useState<{
    day: HeatmapDay;
    x: number;
    y: number;
    sectionWidth: number;
  } | null>(null);
  const [anchorDate, setAnchorDate] = useState<string | null>(null);
  const [selectedRange, setSelectedRange] = useState<{
    start: string;
    end: string;
  } | null>(null);
  const [focusedDate, setFocusedDate] = useState<string | null>(null);
  const [shiftPressed, setShiftPressed] = useState(false);

  useEffect(() => {
    if (prevIsCustomRangeRef.current && !isCustomRange) {
      setSelectedRange(null);
      setAnchorDate(null);
    }
    prevIsCustomRangeRef.current = isCustomRange;
  }, [isCustomRange]);

  useEffect(() => {
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Shift") setShiftPressed(true);
    };
    const onKeyUp = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Shift") setShiftPressed(false);
    };
    const onBlur = () => setShiftPressed(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  const grid = useMemo(() => {
    if (!data?.from || !data?.to) {
      return {
        weeks: [] as Array<
          Array<{ date: string; day: HeatmapDay | null; future: boolean }>
        >,
        flatDates: [] as string[],
        dateIndexMap: new Map<string, number>(),
        monthLabels: [] as Array<string | null>,
        activeDays: 0,
        totalTokens: 0,
        totalRequests: 0,
        totalCostUsd: 0,
      };
    }

    const byDate = new Map<string, HeatmapDay>();
    let totalTokens = 0;
    let totalRequests = 0;
    let totalCostUsd = 0;
    for (const d of data.days) {
      byDate.set(d.date, d);
      totalTokens += d.tokens;
      totalRequests += d.requests;
      totalCostUsd += d.estimatedCostUsd;
    }

    const start = parseLocalDate(data.from);
    const today = parseLocalDate(data.to);
    const todayStr = formatYmd(today);

    const weeks: Array<
      Array<{ date: string; day: HeatmapDay | null; future: boolean }>
    > = [];
    const flatDates: string[] = [];
    const dateIndexMap = new Map<string, number>();
    const monthLabels: Array<string | null> = [];
    let lastMonth = -1;

    for (let w = 0; w < 53; w += 1) {
      const col: Array<{
        date: string;
        day: HeatmapDay | null;
        future: boolean;
      }> = [];
      let label: string | null = null;

      for (let d = 0; d < 7; d += 1) {
        const cur = new Date(
          start.getFullYear(),
          start.getMonth(),
          start.getDate() + w * 7 + d,
        );
        const ymd = formatYmd(cur);
        const future = ymd > todayStr;
        if (d === 0 && cur.getMonth() !== lastMonth && !future) {
          lastMonth = cur.getMonth();
          label = `${cur.getMonth() + 1}月`;
        }
        if (!future) {
          dateIndexMap.set(ymd, flatDates.length);
          flatDates.push(ymd);
        }
        col.push({
          date: ymd,
          day: future ? null : (byDate.get(ymd) ?? null),
          future,
        });
      }
      weeks.push(col);
      monthLabels.push(label);
    }

    return {
      weeks,
      flatDates,
      dateIndexMap,
      monthLabels,
      activeDays: data.days.length,
      totalTokens,
      totalRequests,
      totalCostUsd,
    };
  }, [data]);

  const activeFocusDate = useMemo(() => {
    if (focusedDate && grid.dateIndexMap.has(focusedDate)) {
      return focusedDate;
    }
    if (selectedRange && grid.dateIndexMap.has(selectedRange.end)) {
      return selectedRange.end;
    }
    return grid.flatDates[grid.flatDates.length - 1] ?? null;
  }, [focusedDate, selectedRange, grid.dateIndexMap, grid.flatDates]);

  const thresholds = useMemo(() => {
    if (!data?.days.length) return [Infinity, Infinity, Infinity] as const;
    return buildQuartileThresholds(
      data.days.map((d) => metricScore(d, metric)),
    );
  }, [data, metric]);

  function levelForCell(day: HeatmapDay | null): number {
    if (!day) return 0;
    const score = metricScore(day, metric);
    if (score == null) return 0;
    if (score <= thresholds[0]) return 1;
    if (score <= thresholds[1]) return 2;
    if (score <= thresholds[2]) return 3;
    return 4;
  }

  function handleDayClick(date: string, shiftKey: boolean) {
    setFocusedDate(date);
    if (shiftKey && anchorDate) {
      const start = anchorDate <= date ? anchorDate : date;
      const end = anchorDate <= date ? date : anchorDate;
      setSelectedRange({ start, end });
      return;
    }

    if (
      selectedRange &&
      selectedRange.start === date &&
      selectedRange.end === date
    ) {
      setSelectedRange(null);
      setAnchorDate(null);
      return;
    }
    setAnchorDate(date);
    setSelectedRange({ start: date, end: date });
  }

  function handleCellKeyDown(
    date: string,
    e: KeyboardEvent<HTMLButtonElement>,
  ) {
    const idx = grid.dateIndexMap.get(date);
    if (idx === undefined) return;
    let nextIdx: number | null = null;
    switch (e.key) {
      case "ArrowLeft":
        nextIdx = Math.max(0, idx - 7);
        break;
      case "ArrowRight":
        nextIdx = Math.min(grid.flatDates.length - 1, idx + 7);
        break;
      case "ArrowUp":
        nextIdx = Math.max(0, idx - 1);
        break;
      case "ArrowDown":
        nextIdx = Math.min(grid.flatDates.length - 1, idx + 1);
        break;
      case "Home":
        nextIdx = 0;
        break;
      case "End":
        nextIdx = grid.flatDates.length - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    const targetDate = grid.flatDates[nextIdx];
    if (!targetDate) return;
    setFocusedDate(targetDate);
    cellRefs.current.get(targetDate)?.focus();
  }

  const previewRange = useMemo(() => {
    if (!shiftPressed || !anchorDate || !hover) return null;
    const d = hover.day.date;
    return anchorDate <= d
      ? { start: anchorDate, end: d }
      : { start: d, end: anchorDate };
  }, [shiftPressed, anchorDate, hover]);

  const selectionSummary = useMemo(() => {
    if (!selectedRange || !data?.days) return null;
    let tokens = 0;
    let requests = 0;
    let costUsd = 0;
    let activeDays = 0;
    for (const day of data.days) {
      if (day.date >= selectedRange.start && day.date <= selectedRange.end) {
        tokens += day.tokens;
        requests += day.requests;
        costUsd += day.estimatedCostUsd;
        if (day.tokens > 0 || day.requests > 0) activeDays += 1;
      }
    }
    return { tokens, requests, costUsd, activeDays };
  }, [selectedRange, data]);

  function showCellTooltip(day: HeatmapDay, target: HTMLElement) {
    const section = sectionRef.current;
    if (!section) return;
    const box = section.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    setHover({
      day,
      x: rect.left + rect.width / 2 - box.left,
      y: rect.top - box.top,
      sectionWidth: box.width || 800,
    });
  }

  const levelBg = [
    "bg-slate-100 dark:bg-slate-800/80",
    "bg-emerald-200 dark:bg-emerald-950/90",
    "bg-emerald-300 dark:bg-emerald-800",
    "bg-emerald-500 dark:bg-emerald-600",
    "bg-emerald-600 dark:bg-emerald-400",
  ];

  const hoverRightEdge = hover ? hover.x > hover.sectionWidth - 160 : false;
  const hoverLeftEdge = hover ? hover.x < 140 : false;

  return (
    <section
      ref={sectionRef}
      className="relative rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            className="inline-flex items-center gap-1 text-sm font-semibold text-slate-900 hover:text-emerald-600 dark:text-slate-100 dark:hover:text-emerald-400"
          >
            <ChevronDown
              className={`h-4 w-4 transition-transform ${
                collapsed ? "-rotate-90" : ""
              }`}
            />
            53 周活跃热力图
          </button>
          <span className="text-xs tabular-nums text-slate-400 dark:text-slate-500">
            近一年活跃 {grid.activeDays} 天 ·{" "}
            {formatCompactTokens(grid.totalTokens)} tokens
            {grid.totalCostUsd > 0
              ? ` · ≈ ${formatHeroUsd(grid.totalCostUsd)}`
              : ""}
            {grid.totalRequests > 0
              ? ` · ${grid.totalRequests.toLocaleString("en-US")} 请求`
              : ""}
          </span>
        </div>

        <div className="flex items-center gap-3 text-[10px] text-slate-400 dark:text-slate-500">
          <span className="hidden sm:inline">
            点击单日 · Shift+点击选中连续区间
          </span>
          <div className="flex items-center gap-1.5">
            <span>少</span>
            {levelBg.map((cls) => (
              <span key={cls} className={`h-2.5 w-2.5 rounded-[2px] ${cls}`} />
            ))}
            <span>多</span>
          </div>
        </div>
      </div>

      {error && (
        <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="select-text">读取热力图失败：{error}</span>
        </div>
      )}

      {!collapsed && (
        <div className="mt-3 space-y-2.5">
          <div className="overflow-x-auto pb-1">
            <div className="inline-flex min-w-full flex-col gap-1">
              <div className="flex pl-5 text-[10px] text-slate-400 dark:text-slate-500">
                {grid.monthLabels.map((lbl, idx) => (
                  <div
                    key={`m-${grid.weeks[idx]?.[0]?.date ?? idx}`}
                    className="w-[13px] shrink-0 overflow-visible whitespace-nowrap"
                  >
                    {lbl ?? ""}
                  </div>
                ))}
              </div>

              <div className="flex gap-1">
                <div className="flex w-4 shrink-0 flex-col justify-between py-0.5 text-[10px] text-slate-400 dark:text-slate-500">
                  {WEEKDAY_ITEMS.map((item) => (
                    <span key={item.id} className="h-[11px] leading-[11px]">
                      {item.label}
                    </span>
                  ))}
                </div>

                <div className="flex gap-[2px]">
                  {grid.weeks.map((week) => (
                    <div
                      key={week[0]?.date ?? "w"}
                      className="flex flex-col gap-[2px]"
                    >
                      {week.map((cell) => {
                        if (cell.future) {
                          return (
                            <span
                              key={cell.date}
                              className="h-[11px] w-[11px]"
                            />
                          );
                        }
                        const lvl = levelForCell(cell.day);
                        const isSelected = Boolean(
                          selectedRange &&
                            cell.date >= selectedRange.start &&
                            cell.date <= selectedRange.end,
                        );
                        const isPreview = Boolean(
                          !isSelected &&
                            previewRange &&
                            cell.date >= previewRange.start &&
                            cell.date <= previewRange.end,
                        );
                        const isFocusable = activeFocusDate === cell.date;
                        const resolvedDay: HeatmapDay = cell.day ?? {
                          date: cell.date,
                          tokens: 0,
                          inputTokens: 0,
                          outputTokens: 0,
                          cachedTokens: 0,
                          cacheCreationTokens: 0,
                          reasoningTokens: 0,
                          requests: 0,
                          hitRate: null,
                          estimatedCostUsd: 0,
                        };
                        return (
                          <button
                            key={cell.date}
                            ref={(el) => {
                              if (el) {
                                cellRefs.current.set(cell.date, el);
                              } else {
                                cellRefs.current.delete(cell.date);
                              }
                            }}
                            type="button"
                            tabIndex={isFocusable ? 0 : -1}
                            aria-label={`${cell.date}: ${formatExactTokens(resolvedDay.tokens)} tokens`}
                            onMouseEnter={(e) =>
                              showCellTooltip(resolvedDay, e.currentTarget)
                            }
                            onMouseLeave={() => setHover(null)}
                            onFocus={(e) => {
                              setFocusedDate(cell.date);
                              showCellTooltip(resolvedDay, e.currentTarget);
                            }}
                            onBlur={() => setHover(null)}
                            onKeyDown={(e) => handleCellKeyDown(cell.date, e)}
                            onClick={(e) =>
                              handleDayClick(cell.date, e.shiftKey)
                            }
                            className={`h-[11px] w-[11px] rounded-[2px] border-0 p-0 transition-transform hover:scale-125 ${
                              levelBg[lvl]
                            } ${
                              isSelected
                                ? "ring-1.5 ring-slate-900 dark:ring-white"
                                : isPreview
                                  ? "ring-1 ring-emerald-500 dark:ring-emerald-300"
                                  : ""
                            }`}
                          />
                        );
                      })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {selectedRange && selectionSummary && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs dark:border-emerald-900/60 dark:bg-emerald-950/40">
              <div className="flex flex-wrap items-center gap-3 text-slate-700 dark:text-slate-200">
                <span className="font-semibold tabular-nums">
                  {selectedRange.start === selectedRange.end
                    ? selectedRange.start
                    : `${selectedRange.start} ~ ${selectedRange.end}`}
                </span>
                <span className="tabular-nums">
                  {formatCompactTokens(selectionSummary.tokens)} tokens
                </span>
                {selectionSummary.costUsd > 0 && (
                  <span className="font-medium tabular-nums text-teal-700 dark:text-teal-300">
                    ≈ {formatHeroUsd(selectionSummary.costUsd)}
                  </span>
                )}
                {selectionSummary.requests > 0 && (
                  <span className="tabular-nums">
                    {selectionSummary.requests.toLocaleString("en-US")} 请求
                  </span>
                )}
                <span className="text-slate-500 dark:text-slate-400">
                  活跃 {selectionSummary.activeDays} 天
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    onApplyDateRange(selectedRange.start, selectedRange.end)
                  }
                  className="rounded-md bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
                >
                  {selectedRange.start === selectedRange.end
                    ? "仅看这一天"
                    : "应用区间筛选"}
                </button>
                <button
                  type="button"
                  aria-label="取消选中"
                  onClick={() => {
                    setSelectedRange(null);
                    setAnchorDate(null);
                  }}
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* cc-switch style floating tooltip card above hovered cell */}
      {hover && !collapsed && (
        <div
          style={{
            left: `${hover.x}px`,
            top: `${Math.max(8, hover.y - 8)}px`,
          }}
          className={`pointer-events-none absolute z-30 min-w-44 -translate-y-full rounded-lg border border-slate-200 bg-white/95 px-3 py-2 text-[11px] shadow-lg backdrop-blur-xs dark:border-slate-700 dark:bg-slate-900/95 ${
            hoverRightEdge
              ? "-translate-x-full"
              : hoverLeftEdge
                ? "translate-x-0"
                : "-translate-x-1/2"
          }`}
        >
          <div className="mb-1 font-semibold tabular-nums text-slate-900 dark:text-slate-100">
            {hover.day.date}
          </div>
          <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 tabular-nums">
            <span className="text-slate-500 dark:text-slate-400">Tokens</span>
            <span className="text-right font-semibold text-emerald-600 dark:text-emerald-400">
              {formatCompactTokens(hover.day.tokens)}
            </span>
            <span className="text-slate-500 dark:text-slate-400">预估花费</span>
            <span className="text-right font-semibold text-teal-600 dark:text-teal-400">
              {formatUsd(hover.day.estimatedCostUsd)}
            </span>
            {hover.day.requests > 0 && (
              <>
                <span className="text-slate-500 dark:text-slate-400">
                  请求数
                </span>
                <span className="text-right text-slate-700 dark:text-slate-200">
                  {hover.day.requests.toLocaleString("en-US")}
                </span>
              </>
            )}
            <span className="text-slate-500 dark:text-slate-400">命中率</span>
            <span className="text-right text-slate-700 dark:text-slate-200">
              {formatHitRate(hover.day.hitRate)}
            </span>
          </div>
          {hover.day.tokens > 0 && (
            <div className="mt-1 border-t border-slate-100 pt-1 text-[10px] tabular-nums text-slate-400 dark:border-slate-800 dark:text-slate-500">
              In {formatCompactTokens(hover.day.inputTokens)} · Out{" "}
              {formatCompactTokens(hover.day.outputTokens)} · Cache{" "}
              {formatCompactTokens(
                hover.day.cachedTokens + hover.day.cacheCreationTokens,
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
