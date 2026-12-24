import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Columns3,
  RotateCcw,
  Search,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { queryRequestLogs } from "../lib/api";
import {
  formatCompactTokens,
  formatExactTokens,
  formatExactUsd,
  formatHitRate,
  formatLatencyMs,
  formatLogFullTime,
  formatLogTime,
  formatSpeedExcludeReason,
  formatTps,
  formatUsd,
} from "../lib/format";
import type {
  RequestLogItem,
  RequestLogsResponse,
  UsageFilter,
} from "../types";

interface RequestLogTableProps {
  filter: UsageFilter;
  refreshToken: number;
  rawRetentionDays: number;
  onOpenDetail: (id: number) => void;
}

type ColumnId =
  | "ts"
  | "tool"
  | "model"
  | "project"
  | "speed"
  | "ttft"
  | "duration"
  | "input"
  | "output"
  | "reasoning"
  | "cache"
  | "total"
  | "cost"
  | "hitRate";

interface ColumnDef {
  id: ColumnId;
  label: string;
  group: "identity" | "perf" | "tokens";
  align: "left" | "right";
  locked?: boolean;
  defaultVisible: boolean;
}

const COLUMNS: ColumnDef[] = [
  {
    id: "ts",
    label: "时间",
    group: "identity",
    align: "left",
    locked: true,
    defaultVisible: true,
  },
  {
    id: "tool",
    label: "工具",
    group: "identity",
    align: "left",
    defaultVisible: true,
  },
  {
    id: "model",
    label: "模型",
    group: "identity",
    align: "left",
    defaultVisible: true,
  },
  {
    id: "project",
    label: "项目",
    group: "identity",
    align: "left",
    defaultVisible: true,
  },
  {
    id: "speed",
    label: "速率",
    group: "perf",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "ttft",
    label: "首字",
    group: "perf",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "duration",
    label: "耗时",
    group: "perf",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "input",
    label: "Input",
    group: "tokens",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "output",
    label: "Output",
    group: "tokens",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "reasoning",
    label: "推理",
    group: "tokens",
    align: "right",
    defaultVisible: false,
  },
  {
    id: "cache",
    label: "Cache 读/写",
    group: "tokens",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "total",
    label: "总计",
    group: "tokens",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "cost",
    label: "花费",
    group: "tokens",
    align: "right",
    defaultVisible: true,
  },
  {
    id: "hitRate",
    label: "命中率",
    group: "tokens",
    align: "right",
    defaultVisible: true,
  },
];

const COLUMN_STORAGE_KEY = "tokenarena:request-log-columns:v1";

function defaultColumnVisibility(): Record<ColumnId, boolean> {
  const map = {} as Record<ColumnId, boolean>;
  for (const col of COLUMNS) {
    map[col.id] = col.defaultVisible;
  }
  return map;
}

function loadColumnVisibility(): Record<ColumnId, boolean> {
  const defaults = defaultColumnVisibility();
  try {
    const raw = window.localStorage.getItem(COLUMN_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return defaults;
    for (const col of COLUMNS) {
      if (col.locked) {
        defaults[col.id] = true;
      } else if (typeof parsed[col.id] === "boolean") {
        defaults[col.id] = parsed[col.id] as boolean;
      }
    }
    return defaults;
  } catch {
    return defaults;
  }
}

function formatSpeedTooltip(row: RequestLogItem): string {
  if (row.tps == null) {
    return formatSpeedExcludeReason(row.speedExcludeReason);
  }
  const genTokens = row.outputTokens + row.reasoningTokens;
  const windowMs = row.speedIsEstimated
    ? row.durationMs
    : (row.decodeMs ?? row.durationMs);
  const mode = row.speedIsEstimated
    ? "日志时间戳或总耗时估算 (≈)"
    : "工具原生精确流式解码计时";
  return `${formatTps(row.tps, row.speedIsEstimated)} · 生成 ${formatExactTokens(genTokens)} tokens / ${formatLatencyMs(windowMs)} · ${mode}`;
}

function formatDurationTooltip(row: RequestLogItem): string {
  if (row.durationMs == null) return "未记录请求耗时";
  const parts = [`总耗时 ${row.durationMs.toLocaleString("en-US")}ms`];
  if (row.ttftMs != null) {
    parts.push(`首字 ${row.ttftMs.toLocaleString("en-US")}ms`);
  }
  if (row.decodeMs != null) {
    parts.push(`流式 ${row.decodeMs.toLocaleString("en-US")}ms`);
  }
  parts.push(row.timingEstimated ? "会话日志估算" : "原生计时");
  return parts.join(" · ");
}

export function RequestLogTable({
  filter,
  refreshToken,
  rawRetentionDays,
  onOpenDetail,
}: RequestLogTableProps) {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [sortBy, setSortBy] = useState("ts");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [visibleCols, setVisibleCols] =
    useState<Record<ColumnId, boolean>>(loadColumnVisibility);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const columnsMenuRef = useRef<HTMLDivElement | null>(null);

  const [data, setData] = useState<RequestLogsResponse>({
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
  });

  const filterSignature = `${filter.preset}|${filter.customStartDate ?? ""}|${filter.customEndDate ?? ""}|${filter.source ?? ""}|${filter.model ?? ""}|${filter.project ?? ""}|${filter.sessionId ?? ""}`;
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
    try {
      window.localStorage.setItem(
        COLUMN_STORAGE_KEY,
        JSON.stringify(visibleCols),
      );
    } catch {
      // Ignore storage write errors.
    }
  }, [visibleCols]);

  useEffect(() => {
    if (!columnsOpen) return;
    function handleOutside(e: MouseEvent) {
      if (
        columnsMenuRef.current &&
        !columnsMenuRef.current.contains(e.target as Node)
      ) {
        setColumnsOpen(false);
      }
    }
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [columnsOpen]);

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    setLoading(true);
    setError(null);
    void queryRequestLogs({
      filter: {
        ...filter,
        search: debouncedSearch || undefined,
      },
      sortBy,
      sortDir: "desc",
      page,
      pageSize,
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
  }, [filter, debouncedSearch, sortBy, page, pageSize, refreshToken]);

  const activeColumns = COLUMNS.filter((col) => visibleCols[col.id]);
  const totalPages = Math.max(1, Math.ceil(data.total / data.pageSize));

  function toggleColumn(id: ColumnId) {
    const def = COLUMNS.find((c) => c.id === id);
    if (!def || def.locked) return;
    setVisibleCols((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative min-w-56 flex-1 sm:max-w-72">
          <Search className="pointer-events-none absolute top-2 left-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            type="text"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="搜索模型、项目或 Session ID..."
            className="h-8 w-full rounded-lg border border-slate-200 bg-slate-50 pr-3 pl-8 text-xs text-slate-800 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-[11px] text-slate-400 dark:text-slate-500">
            本地保留近 {rawRetentionDays} 天（≈ 表示日志估算，绝不上传）
          </span>
          <select
            aria-label="请求排序方式"
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.target.value);
              setPage(1);
            }}
            className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-700 outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
          >
            <option value="ts">最新时间</option>
            <option value="cost">最高花费</option>
            <option value="totalTokens">最高总消耗</option>
            <option value="outputTokens">最高输出</option>
            <option value="cachedTokens">最高缓存命中</option>
            <option value="speed">最快速率</option>
            <option value="duration">最长耗时</option>
            <option value="ttft">最高首字延迟</option>
          </select>

          <select
            aria-label="每页条数"
            value={pageSize}
            onChange={(e) => {
              setPageSize(Number(e.target.value));
              setPage(1);
            }}
            className="h-8 rounded-lg border border-slate-200 bg-slate-50 px-2 text-xs text-slate-700 outline-none dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
          >
            <option value={20}>20 条/页</option>
            <option value={50}>50 条/页</option>
            <option value={100}>100 条/页</option>
          </select>

          <div ref={columnsMenuRef} className="relative">
            <button
              type="button"
              onClick={() => setColumnsOpen((prev) => !prev)}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 text-xs text-slate-700 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Columns3 className="h-3.5 w-3.5" />
              显示列
            </button>

            {columnsOpen && (
              <div className="absolute right-0 z-30 mt-1.5 w-52 rounded-lg border border-slate-200 bg-white p-2 shadow-lg dark:border-slate-700 dark:bg-slate-900">
                <div className="mb-1.5 flex items-center justify-between border-b border-slate-100 pb-1.5 dark:border-slate-800">
                  <span className="text-[11px] font-semibold text-slate-700 dark:text-slate-200">
                    自定义显示列
                  </span>
                  <button
                    type="button"
                    onClick={() => setVisibleCols(defaultColumnVisibility())}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                  >
                    <RotateCcw className="h-2.5 w-2.5" />
                    重置
                  </button>
                </div>
                <div className="max-h-64 space-y-1 overflow-y-auto">
                  {COLUMNS.map((col) => (
                    <label
                      key={col.id}
                      className={`flex cursor-pointer items-center justify-between rounded px-1.5 py-1 text-xs hover:bg-slate-50 dark:hover:bg-slate-800/70 ${
                        col.locked ? "opacity-60" : ""
                      }`}
                    >
                      <span className="flex items-center gap-2 text-slate-700 dark:text-slate-200">
                        <input
                          type="checkbox"
                          checked={visibleCols[col.id]}
                          disabled={col.locked}
                          onChange={() => toggleColumn(col.id)}
                          className="h-3.5 w-3.5 rounded border-slate-300 accent-emerald-600"
                        />
                        {col.label}
                      </span>
                      <span className="text-[10px] text-slate-400">
                        {col.group === "perf"
                          ? "性能"
                          : col.group === "tokens"
                            ? "用量"
                            : "基础"}
                      </span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="select-text">查询请求明细失败：{error}</span>
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] text-slate-500 dark:border-slate-800 dark:bg-slate-950/60 dark:text-slate-400">
              {activeColumns.map((col, idx) => {
                const prevGroup = idx > 0 ? activeColumns[idx - 1].group : null;
                const divider =
                  prevGroup !== null && prevGroup !== col.group
                    ? "border-l border-slate-200/70 dark:border-slate-800/80"
                    : "";
                return (
                  <th
                    key={col.id}
                    className={`whitespace-nowrap px-3 py-2 font-medium ${
                      col.align === "right" ? "text-right" : "text-left"
                    } ${divider}`}
                  >
                    {col.label}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-slate-800/70">
            {loading && data.items.length === 0 ? (
              <tr>
                <td
                  colSpan={activeColumns.length}
                  className="py-10 text-center text-slate-400"
                >
                  加载中...
                </td>
              </tr>
            ) : error && data.items.length === 0 ? (
              <tr>
                <td
                  colSpan={activeColumns.length}
                  className="select-text py-10 text-center text-rose-500 dark:text-rose-400"
                >
                  请求明细加载失败：{error}
                </td>
              </tr>
            ) : data.items.length === 0 ? (
              <tr>
                <td
                  colSpan={activeColumns.length}
                  className="py-10 text-center text-slate-400"
                >
                  当前筛选条件下暂无请求明细
                </td>
              </tr>
            ) : (
              data.items.map((row) => (
                <tr
                  key={row.id}
                  onClick={() => onOpenDetail(row.id)}
                  className="cursor-pointer transition-colors hover:bg-emerald-50/40 dark:hover:bg-slate-800/60"
                >
                  {activeColumns.map((col, idx) => {
                    const prevGroup =
                      idx > 0 ? activeColumns[idx - 1].group : null;
                    const divider =
                      prevGroup !== null && prevGroup !== col.group
                        ? "border-l border-slate-100 dark:border-slate-800/70"
                        : "";
                    return (
                      <RequestCell
                        key={col.id}
                        colId={col.id}
                        row={row}
                        dividerClass={divider}
                      />
                    );
                  })}
                </tr>
              ))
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

function RequestCell({
  colId,
  row,
  dividerClass,
}: {
  colId: ColumnId;
  row: RequestLogItem;
  dividerClass: string;
}) {
  switch (colId) {
    case "ts":
      return (
        <td
          title={formatLogFullTime(row.tsMs)}
          className={`whitespace-nowrap px-3 py-2 tabular-nums text-slate-500 dark:text-slate-400 ${dividerClass}`}
        >
          {formatLogTime(row.tsMs)}
        </td>
      );
    case "tool":
      return (
        <td
          className={`whitespace-nowrap px-3 py-2 font-medium text-slate-700 dark:text-slate-300 ${dividerClass}`}
        >
          {row.toolName}
        </td>
      );
    case "model":
      return (
        <td
          title={row.model}
          className={`max-w-44 truncate px-3 py-2 font-mono text-[11px] text-slate-800 dark:text-slate-200 ${dividerClass}`}
        >
          {row.model}
        </td>
      );
    case "project":
      return (
        <td
          title={row.project}
          className={`max-w-36 truncate px-3 py-2 ${
            row.project === "unknown"
              ? "text-slate-400 dark:text-slate-500"
              : "text-slate-600 dark:text-slate-300"
          } ${dividerClass}`}
        >
          {row.project}
        </td>
      );
    case "speed":
      return (
        <td
          title={formatSpeedTooltip(row)}
          className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
            row.tps != null
              ? row.speedIsEstimated
                ? "text-sky-600/80 dark:text-sky-400/80"
                : "font-medium text-sky-600 dark:text-sky-400"
              : "text-slate-300 dark:text-slate-600"
          } ${dividerClass}`}
        >
          {formatTps(row.tps, row.speedIsEstimated)}
        </td>
      );
    case "ttft":
      return (
        <td
          title={
            row.ttftMs != null
              ? `首字延迟 ${row.ttftMs.toLocaleString("en-US")}ms${
                  row.timingEstimated ? "（日志估算）" : "（原生计时）"
                }`
              : "未记录首字延迟"
          }
          className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
            row.ttftMs != null
              ? "text-amber-600 dark:text-amber-400"
              : "text-slate-300 dark:text-slate-600"
          } ${dividerClass}`}
        >
          {formatLatencyMs(row.ttftMs, row.timingEstimated)}
        </td>
      );
    case "duration":
      return (
        <td
          title={formatDurationTooltip(row)}
          className={`whitespace-nowrap px-3 py-2 text-right tabular-nums ${
            row.durationMs != null
              ? "text-slate-600 dark:text-slate-300"
              : "text-slate-300 dark:text-slate-600"
          } ${dividerClass}`}
        >
          {formatLatencyMs(row.durationMs, row.timingEstimated)}
        </td>
      );
    case "input":
      return (
        <td
          title={formatExactTokens(row.inputTokens)}
          className={`px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300 ${dividerClass}`}
        >
          {formatCompactTokens(row.inputTokens)}
        </td>
      );
    case "output":
      return (
        <td
          title={formatExactTokens(row.outputTokens)}
          className={`px-3 py-2 text-right tabular-nums text-slate-600 dark:text-slate-300 ${dividerClass}`}
        >
          {formatCompactTokens(row.outputTokens)}
        </td>
      );
    case "reasoning":
      return (
        <td
          title={formatExactTokens(row.reasoningTokens)}
          className={`px-3 py-2 text-right tabular-nums text-violet-600 dark:text-violet-400 ${dividerClass}`}
        >
          {row.reasoningTokens > 0
            ? formatCompactTokens(row.reasoningTokens)
            : "0"}
        </td>
      );
    case "cache":
      return (
        <td
          className={`whitespace-nowrap px-3 py-2 text-right tabular-nums text-[11px] text-slate-500 dark:text-slate-400 ${dividerClass}`}
        >
          {formatCompactTokens(row.cachedTokens)} /{" "}
          {formatCompactTokens(row.cacheCreationTokens)}
        </td>
      );
    case "total":
      return (
        <td
          title={formatExactTokens(row.totalTokens)}
          className={`px-3 py-2 text-right font-semibold tabular-nums text-slate-900 dark:text-slate-100 ${dividerClass}`}
        >
          {formatCompactTokens(row.totalTokens)}
        </td>
      );
    case "cost":
      return (
        <td
          title={
            row.estimatedCostUsd != null
              ? `${formatExactUsd(row.estimatedCostUsd)}${
                  row.matchedModel
                    ? ` · 计价模型 ${row.matchedModel}${
                        row.priceProvider ? ` (${row.priceProvider})` : ""
                      }`
                    : ""
                }`
              : "未匹配到该模型的单价"
          }
          className={`whitespace-nowrap px-3 py-2 text-right font-medium tabular-nums ${
            row.estimatedCostUsd != null
              ? "text-teal-600 dark:text-teal-400"
              : "text-slate-300 dark:text-slate-600"
          } ${dividerClass}`}
        >
          {formatUsd(row.estimatedCostUsd)}
        </td>
      );
    case "hitRate":
      return (
        <td
          className={`px-3 py-2 text-right tabular-nums text-emerald-600 dark:text-emerald-400 ${dividerClass}`}
        >
          {formatHitRate(row.cacheHitRate)}
        </td>
      );
  }
}

export function PaginationBar({
  page,
  totalPages,
  total,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  total: number;
  onPageChange: (next: number) => void;
}) {
  return (
    <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
      <span className="tabular-nums">
        共 {total.toLocaleString("en-US")} 条 · 第 {page} / {totalPages} 页
      </span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-label="上一页"
          disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-800 dark:hover:bg-slate-800"
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          aria-label="下一页"
          disabled={page >= totalPages}
          onClick={() => onPageChange(page + 1)}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-slate-200 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-800 dark:hover:bg-slate-800"
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
