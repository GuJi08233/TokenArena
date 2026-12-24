import { AlertCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { queryDimensionStats } from "../lib/api";
import {
  formatCompactTokens,
  formatExactTokens,
  formatExactUsd,
  formatHitRate,
  formatLatencyMs,
  formatTps,
  formatUsd,
} from "../lib/format";
import type { DimensionStatRow, UsageFilter } from "../types";

interface DimensionStatsTableProps {
  dimension: "model" | "tool" | "project";
  filter: UsageFilter;
  refreshToken: number;
  onSelectKey: (key: string) => void;
}

type DimensionSortKey =
  | "totalTokens"
  | "cost"
  | "requests"
  | "hitRate"
  | "speed"
  | "ttft";

export function DimensionStatsTable({
  dimension,
  filter,
  refreshToken,
  onSelectKey,
}: DimensionStatsTableProps) {
  const [rows, setRows] = useState<DimensionStatRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<DimensionSortKey>("totalTokens");

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    setLoading(true);
    setError(null);
    void queryDimensionStats(filter, dimension)
      .then((res) => {
        if (active) {
          setRows(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [filter, dimension, refreshToken]);

  const sorted = useMemo(() => {
    return [...rows].sort((a, b) => {
      if (sortBy === "cost") {
        if (b.estimatedCostUsd !== a.estimatedCostUsd) {
          return b.estimatedCostUsd - a.estimatedCostUsd;
        }
      }
      if (sortBy === "requests") return b.requests - a.requests;
      if (sortBy === "hitRate") {
        return (b.cacheHitRate ?? -1) - (a.cacheHitRate ?? -1);
      }
      if (sortBy === "speed") {
        return (b.medianTps ?? -1) - (a.medianTps ?? -1);
      }
      if (sortBy === "ttft") {
        const av = a.medianTtftMs ?? Number.POSITIVE_INFINITY;
        const bv = b.medianTtftMs ?? Number.POSITIVE_INFINITY;
        if (av !== bv) return av - bv;
      }
      return b.totalTokens - a.totalTokens;
    });
  }, [rows, sortBy]);

  const dimLabel =
    dimension === "model" ? "模型" : dimension === "tool" ? "工具" : "项目";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="text-slate-500 dark:text-slate-400">
          共 {sorted.length} 个{dimLabel} · 点击行可联动筛选全局视图
        </span>
        <select
          aria-label={`${dimLabel}排序方式`}
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as DimensionSortKey)}
          className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-700 outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
        >
          <option value="totalTokens">按总消耗排序</option>
          <option value="cost">按预估花费排序</option>
          <option value="requests">按请求数排序</option>
          <option value="hitRate">按缓存命中率排序</option>
          <option value="speed">按生成速率排行</option>
          <option value="ttft">按首字延迟最快</option>
        </select>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="select-text">
            查询{dimLabel}统计失败：{error}
          </span>
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
              <th className="px-3 py-2 font-medium">{dimLabel}</th>
              <th className="px-3 py-2 text-right font-medium">占比</th>
              <th className="px-3 py-2 text-right font-medium">请求 / 会话</th>
              <th className="border-l border-slate-200/70 px-3 py-2 text-right font-medium dark:border-slate-800/80">
                中位速率
              </th>
              <th className="px-3 py-2 text-right font-medium">中位首字</th>
              <th className="px-3 py-2 text-right font-medium">平均耗时</th>
              <th className="border-l border-slate-200/70 px-3 py-2 text-right font-medium dark:border-slate-800/80">
                Input
              </th>
              <th className="px-3 py-2 text-right font-medium">Output</th>
              <th className="px-3 py-2 text-right font-medium">Cache 读/写</th>
              <th className="px-3 py-2 text-right font-medium">Reasoning</th>
              <th className="px-3 py-2 text-right font-medium">总 Tokens</th>
              <th className="px-3 py-2 text-right font-medium">预估花费</th>
              <th className="px-3 py-2 text-right font-medium">命中率</th>
              <th className="px-3 py-2 text-right font-medium">均值/请求</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
            {loading && sorted.length === 0 ? (
              <tr>
                <td colSpan={14} className="py-10 text-center text-slate-400">
                  加载中...
                </td>
              </tr>
            ) : error && sorted.length === 0 ? (
              <tr>
                <td
                  colSpan={14}
                  className="select-text py-10 text-center text-rose-500 dark:text-rose-400"
                >
                  {dimLabel}统计加载失败：{error}
                </td>
              </tr>
            ) : sorted.length === 0 ? (
              <tr>
                <td colSpan={14} className="py-10 text-center text-slate-400">
                  暂无{dimLabel}统计数据
                </td>
              </tr>
            ) : (
              sorted.map((row) => (
                <tr
                  key={row.key}
                  onClick={() => onSelectKey(row.key)}
                  className="cursor-pointer transition-colors hover:bg-emerald-50/40 dark:hover:bg-slate-800/60"
                >
                  <td
                    title={row.label}
                    className={`max-w-48 truncate px-3 py-2 font-medium text-slate-800 dark:text-slate-200 ${
                      dimension === "model" ? "font-mono text-[11px]" : ""
                    }`}
                  >
                    {row.label}
                  </td>
                  <td className="w-24 px-3 py-2 text-right tabular-nums text-slate-500 dark:text-slate-400">
                    <div className="flex flex-col items-end gap-1">
                      <span>{row.sharePct.toFixed(1)}%</span>
                      <div className="h-1.5 w-16 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                        <div
                          style={{
                            width: `${Math.max(row.sharePct > 0 ? 4 : 0, Math.min(100, row.sharePct))}%`,
                          }}
                          className="h-full rounded-full bg-emerald-500/80 dark:bg-emerald-400/80"
                        />
                      </div>
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300">
                    {row.requests.toLocaleString("en-US")} /{" "}
                    {row.sessions.toLocaleString("en-US")}
                  </td>
                  <td
                    title={
                      row.medianTps != null
                        ? `${formatTps(row.medianTps, row.speedIsEstimated)} · ${row.speedSampleCount} 条有效速率样本（${
                            row.speedIsEstimated ? "日志估算" : "原生计时"
                          }）`
                        : "暂无有效速率样本"
                    }
                    className={`whitespace-nowrap border-l border-slate-100 px-3 py-2 text-right tabular-nums dark:border-slate-800/70 ${
                      row.medianTps != null
                        ? "font-medium text-sky-600 dark:text-sky-400"
                        : "text-slate-300 dark:text-slate-600"
                    }`}
                  >
                    {formatTps(row.medianTps, row.speedIsEstimated)}
                  </td>
                  <td
                    title={
                      row.medianTtftMs != null
                        ? `中位首字延迟 ${row.medianTtftMs.toLocaleString("en-US")}ms${
                            row.ttftIsEstimated
                              ? "（日志估算）"
                              : "（原生计时）"
                          }`
                        : "暂无首字延迟样本"
                    }
                    className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
                      row.medianTtftMs != null
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-slate-300 dark:text-slate-600"
                    }`}
                  >
                    {formatLatencyMs(row.medianTtftMs, row.ttftIsEstimated)}
                  </td>
                  <td
                    className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
                      row.avgDurationMs != null
                        ? "text-slate-600 dark:text-slate-300"
                        : "text-slate-300 dark:text-slate-600"
                    }`}
                  >
                    {formatLatencyMs(row.avgDurationMs)}
                  </td>
                  <td className="border-l border-slate-100 px-3 py-2 text-right tabular-nums text-slate-600 dark:border-slate-800/70 dark:text-slate-300">
                    {formatCompactTokens(row.inputTokens)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300">
                    {formatCompactTokens(row.outputTokens)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-[11px] text-slate-500 dark:text-slate-400">
                    {formatCompactTokens(row.cachedTokens)} /{" "}
                    {formatCompactTokens(row.cacheCreationTokens)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-500 dark:text-slate-400">
                    {formatCompactTokens(row.reasoningTokens)}
                  </td>
                  <td
                    title={formatExactTokens(row.totalTokens)}
                    className="px-3 py-2 text-right font-semibold tabular-nums text-slate-900 dark:text-slate-100"
                  >
                    {formatCompactTokens(row.totalTokens)}
                  </td>
                  <td
                    title={
                      row.hasPricing
                        ? `${formatExactUsd(row.estimatedCostUsd)}（占总花费 ${row.costSharePct.toFixed(1)}%）`
                        : "未匹配价格"
                    }
                    className={`whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums ${
                      row.hasPricing
                        ? "text-teal-600 dark:text-teal-400"
                        : "text-slate-300 dark:text-slate-600"
                    }`}
                  >
                    {row.hasPricing ? formatUsd(row.estimatedCostUsd) : "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-emerald-600 dark:text-emerald-400">
                    {formatHitRate(row.cacheHitRate)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums text-slate-500 dark:text-slate-400">
                    {row.avgTokensPerRequest != null
                      ? formatCompactTokens(row.avgTokensPerRequest)
                      : "—"}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
