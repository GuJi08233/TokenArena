import { AlertCircle, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { querySessions } from "../lib/api";
import {
  formatCompactTokens,
  formatDuration,
  formatExactTokens,
  formatExactUsd,
  formatHitRate,
  formatLatencyMs,
  formatLogTime,
  formatTps,
  formatUsd,
} from "../lib/format";
import type { SessionLogItem, SessionsResponse, UsageFilter } from "../types";
import { PaginationBar } from "./RequestLogTable";

interface SessionsTableProps {
  filter: UsageFilter;
  refreshToken: number;
  onDrillDownSession: (session: SessionLogItem) => void;
}

function sessionDurationTooltip(row: SessionLogItem): string {
  const parts: string[] = [];
  if (row.activeSeconds > 0) {
    parts.push(`活跃时长 ${formatDuration(row.activeSeconds)}`);
  }
  if (row.durationSeconds > 0) {
    parts.push(`首尾跨度 ${formatDuration(row.durationSeconds)}`);
  }
  if (row.timedDurationMs > 0) {
    parts.push(`累计模型耗时 ${formatLatencyMs(row.timedDurationMs)}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "会话耗时不足 1 分钟";
}

export function SessionsTable({
  filter,
  refreshToken,
  onDrillDownSession,
}: SessionsTableProps) {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [sortBy, setSortBy] = useState("lastMessage");
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionsResponse>({
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
  });

  const filterSignature = `${filter.preset}|${filter.customStartDate ?? ""}|${filter.customEndDate ?? ""}|${filter.source ?? ""}|${filter.model ?? ""}|${filter.project ?? ""}`;
  const [prevFilterSignature, setPrevFilterSignature] =
    useState(filterSignature);
  if (prevFilterSignature !== filterSignature) {
    setPrevFilterSignature(filterSignature);
    if (page !== 1) setPage(1);
  }

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    setLoading(true);
    setError(null);
    void querySessions({
      filter: {
        ...filter,
        search: debouncedSearch || undefined,
      },
      sortBy,
      sortDir: "desc",
      page,
      pageSize: 20,
    })
      .then((res) => {
        if (active) {
          setData(res);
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
  }, [filter, debouncedSearch, sortBy, page, refreshToken]);

  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-56 flex-1 sm:max-w-72">
          <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="搜索项目、模型或工具..."
            className="h-8 w-full rounded-lg border border-slate-200 bg-slate-50 pr-3 pl-8 text-xs text-slate-800 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
          />
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="text-[11px] text-slate-400 dark:text-slate-500">
            点击会话行可直达该会话全部请求明细
          </span>
          <select
            aria-label="会话排序方式"
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.target.value);
              setPage(1);
            }}
            className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-700 outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
          >
            <option value="lastMessage">最近活跃</option>
            <option value="cost">最高花费</option>
            <option value="totalTokens">最高总消耗</option>
            <option value="messageCount">最多消息</option>
            <option value="activeSeconds">最长耗时</option>
          </select>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="select-text">查询会话列表失败：{error}</span>
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
              <th className="px-3 py-2 font-medium">项目 / 工具</th>
              <th className="px-3 py-2 font-medium">主模型</th>
              <th className="px-3 py-2 text-right font-medium">消息数</th>
              <th className="px-3 py-2 text-right font-medium">时长</th>
              <th className="border-l border-slate-200/70 px-3 py-2 text-right font-medium dark:border-slate-800/80">
                中位速率
              </th>
              <th className="px-3 py-2 text-right font-medium">中位首字</th>
              <th className="border-l border-slate-200/70 px-3 py-2 text-right font-medium dark:border-slate-800/80">
                In / Out / Cache / Reason
              </th>
              <th className="px-3 py-2 text-right font-medium">总计</th>
              <th className="px-3 py-2 text-right font-medium">花费</th>
              <th className="px-3 py-2 text-right font-medium">命中率</th>
              <th className="px-3 py-2 text-right font-medium">最后活跃</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
            {loading && data.items.length === 0 ? (
              <tr>
                <td colSpan={11} className="py-10 text-center text-slate-400">
                  加载中...
                </td>
              </tr>
            ) : error && data.items.length === 0 ? (
              <tr>
                <td
                  colSpan={11}
                  className="select-text py-10 text-center text-rose-500 dark:text-rose-400"
                >
                  会话列表加载失败：{error}
                </td>
              </tr>
            ) : data.items.length === 0 ? (
              <tr>
                <td colSpan={11} className="py-10 text-center text-slate-400">
                  当前筛选条件下暂无会话记录
                </td>
              </tr>
            ) : (
              data.items.map((row) => {
                const effectiveSeconds =
                  row.activeSeconds > 0
                    ? row.activeSeconds
                    : row.durationSeconds;
                const durationSub =
                  row.timedDurationMs > 0
                    ? `模型 ${formatLatencyMs(row.timedDurationMs)}`
                    : row.activeSeconds === 0 && row.durationSeconds > 0
                      ? "跨度"
                      : null;

                return (
                  <tr
                    key={row.id}
                    onClick={() => onDrillDownSession(row)}
                    className="cursor-pointer transition-colors hover:bg-emerald-50/40 dark:hover:bg-slate-800/60"
                  >
                    <td className="max-w-52 px-3 py-2">
                      <div
                        title={row.project}
                        className="truncate font-medium text-slate-800 dark:text-slate-200"
                      >
                        {row.project}
                      </div>
                      <div className="truncate text-[11px] text-slate-400">
                        {row.toolName}
                      </div>
                    </td>
                    <td className="max-w-44 px-3 py-2">
                      <div
                        title={row.primaryModel}
                        className="truncate font-mono text-[11px] text-slate-700 dark:text-slate-300"
                      >
                        {row.primaryModel}
                      </div>
                      {row.modelUsages.length > 1 && (
                        <div className="text-[10px] text-slate-400">
                          共 {row.modelUsages.length} 个模型
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300">
                      {row.messageCount.toLocaleString("en-US")}
                    </td>
                    <td
                      title={sessionDurationTooltip(row)}
                      className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300"
                    >
                      <div>{formatDuration(effectiveSeconds)}</div>
                      {durationSub && (
                        <div className="text-[10px] text-slate-400">
                          {durationSub}
                        </div>
                      )}
                    </td>
                    <td
                      className={`whitespace-nowrap border-l border-slate-100 px-3 py-2 text-right tabular-nums dark:border-slate-800/70 ${
                        row.medianTps != null
                          ? "font-medium text-sky-600 dark:text-sky-400"
                          : "text-slate-300 dark:text-slate-600"
                      }`}
                    >
                      {formatTps(row.medianTps, row.speedIsEstimated)}
                    </td>
                    <td
                      className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
                        row.medianTtftMs != null
                          ? "text-amber-600 dark:text-amber-400"
                          : "text-slate-300 dark:text-slate-600"
                      }`}
                    >
                      {formatLatencyMs(row.medianTtftMs, row.ttftIsEstimated)}
                    </td>
                    <td className="whitespace-nowrap border-l border-slate-100 px-3 py-2 text-right tabular-nums text-[11px] text-slate-500 dark:border-slate-800/70 dark:text-slate-400">
                      {formatCompactTokens(row.inputTokens)} /{" "}
                      {formatCompactTokens(row.outputTokens)} /{" "}
                      {formatCompactTokens(
                        row.cachedTokens + row.cacheCreationTokens,
                      )}{" "}
                      / {formatCompactTokens(row.reasoningTokens)}
                    </td>
                    <td
                      title={formatExactTokens(row.totalTokens)}
                      className="px-3 py-2 text-right font-semibold tabular-nums text-slate-900 dark:text-slate-100"
                    >
                      {formatCompactTokens(row.totalTokens)}
                    </td>
                    <td
                      title={
                        row.estimatedCostUsd != null
                          ? formatExactUsd(row.estimatedCostUsd)
                          : "未匹配价格"
                      }
                      className={`whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums ${
                        row.estimatedCostUsd != null
                          ? "text-teal-600 dark:text-teal-400"
                          : "text-slate-300 dark:text-slate-600"
                      }`}
                    >
                      {formatUsd(row.estimatedCostUsd)}
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums text-emerald-600 dark:text-emerald-400">
                      {formatHitRate(row.cacheHitRate)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-right tabular-nums text-slate-400">
                      {formatLogTime(row.lastMessageMs)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <PaginationBar
        page={data.page}
        totalPages={totalPages}
        total={data.total}
        onPageChange={setPage}
      />
    </div>
  );
}
