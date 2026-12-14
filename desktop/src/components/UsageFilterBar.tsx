import { Calendar, Cloud, FilterX, RefreshCw, X } from "lucide-react";
import { formatCompactTokens, formatTimeShort } from "../lib/format";
import type { FilterOptions, UsageFilter, UsageRangePreset } from "../types";

interface UsageFilterBarProps {
  filter: UsageFilter;
  filterOptions: FilterOptions;
  lastRefreshedAt: string | null;
  autoRefreshIntervalMs: number;
  scanRunning: boolean;
  syncRunning: boolean;
  uploadReady: boolean;
  onFilterChange: (next: UsageFilter) => void;
  onRefresh: () => Promise<void>;
  onAutoRefreshIntervalChange: (nextMs: number) => Promise<void>;
  onSyncNow: () => Promise<void>;
}

const AUTO_REFRESH_OPTIONS = [
  { label: "自动刷新：关", value: 0 },
  { label: "每 15 秒", value: 15_000 },
  { label: "每 30 秒", value: 30_000 },
  { label: "每 1 分钟", value: 60_000 },
  { label: "每 5 分钟", value: 5 * 60_000 },
];

function formatRefreshIntervalLabel(ms: number): string {
  if (ms % 60_000 === 0) {
    return `${ms / 60_000} 分钟`;
  }
  return `${Math.round(ms / 1000)} 秒`;
}

const PRESETS: Array<{ id: UsageRangePreset; label: string }> = [
  { id: "today", label: "今日" },
  { id: "24h", label: "24h" },
  { id: "7d", label: "7 天" },
  { id: "14d", label: "14 天" },
  { id: "30d", label: "30 天" },
  { id: "all", label: "全部" },
];

export function UsageFilterBar({
  filter,
  filterOptions,
  lastRefreshedAt,
  autoRefreshIntervalMs,
  scanRunning,
  syncRunning,
  uploadReady,
  onFilterChange,
  onRefresh,
  onAutoRefreshIntervalChange,
  onSyncNow,
}: UsageFilterBarProps) {
  const hasScopedFilter = Boolean(
    filter.source ||
      filter.model ||
      filter.project ||
      filter.sessionId ||
      filter.preset === "custom",
  );

  const customLabel =
    filter.preset === "custom" && filter.customStartDate
      ? filter.customEndDate && filter.customEndDate !== filter.customStartDate
        ? `${filter.customStartDate} ~ ${filter.customEndDate}`
        : filter.customStartDate
      : null;

  return (
    <div className="space-y-2 rounded-xl border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-slate-200 bg-slate-100 p-0.5 dark:border-slate-800 dark:bg-slate-950">
            {PRESETS.map((item) => {
              const active = filter.preset === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() =>
                    onFilterChange({
                      ...filter,
                      preset: item.id,
                      customStartDate: undefined,
                      customEndDate: undefined,
                    })
                  }
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    active
                      ? "bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100"
                      : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>

          {customLabel && (
            <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 py-1 text-xs font-medium text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-300">
              <Calendar className="h-3 w-3" />
              {customLabel}
              <button
                type="button"
                aria-label="清除自定义日期"
                onClick={() =>
                  onFilterChange({
                    ...filter,
                    preset: "7d",
                    customStartDate: undefined,
                    customEndDate: undefined,
                  })
                }
                className="ml-0.5 hover:text-emerald-900 dark:hover:text-emerald-100"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-950">
            <span
              title={
                autoRefreshIntervalMs > 0
                  ? autoRefreshIntervalMs < 60_000
                    ? `窗口打开时每 ${formatRefreshIntervalLabel(autoRefreshIntervalMs)}自动增量刷新，最小化到托盘后自动降频为每 1 分钟`
                    : `每 ${formatRefreshIntervalLabel(autoRefreshIntervalMs)}自动增量刷新（最小化到托盘后保持后台刷新）`
                  : "当前仅手动刷新"
              }
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] text-slate-500 dark:text-slate-400"
            >
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  autoRefreshIntervalMs > 0
                    ? "bg-emerald-500"
                    : "bg-slate-300 dark:bg-slate-600"
                }`}
              />
              <span className="tabular-nums">
                刷新于 {formatTimeShort(lastRefreshedAt)}
              </span>
            </span>

            <span
              aria-hidden="true"
              className="h-4 w-px bg-slate-200 dark:bg-slate-800"
            />

            <select
              aria-label="自动刷新频率"
              value={autoRefreshIntervalMs}
              onChange={(e) =>
                void onAutoRefreshIntervalChange(Number(e.target.value))
              }
              className="h-7 cursor-pointer border-0 bg-transparent px-2 text-[11px] text-slate-600 outline-none hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-900"
            >
              {AUTO_REFRESH_OPTIONS.map((opt) => (
                <option
                  key={opt.value}
                  value={opt.value}
                  className="bg-white text-slate-800 dark:bg-slate-900 dark:text-slate-200"
                >
                  {opt.label}
                </option>
              ))}
            </select>

            <span
              aria-hidden="true"
              className="h-4 w-px bg-slate-200 dark:bg-slate-800"
            />

            <button
              type="button"
              disabled={scanRunning || syncRunning}
              onClick={() => void onRefresh()}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${scanRunning ? "animate-spin" : ""}`}
              />
              {scanRunning ? "扫描中..." : "刷新"}
            </button>
          </div>
          {uploadReady && (
            <button
              type="button"
              disabled={scanRunning || syncRunning}
              onClick={() => void onSyncNow()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Cloud className="h-3.5 w-3.5" />
              {syncRunning ? "上报中..." : "立即上报"}
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="按工具筛选"
          value={filter.source ?? ""}
          onChange={(e) =>
            onFilterChange({
              ...filter,
              source: e.target.value || undefined,
            })
          }
          className="h-7 max-w-44 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-700 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
        >
          <option value="">全部工具 ({filterOptions.tools.length})</option>
          {filterOptions.tools.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label} ({formatCompactTokens(item.totalTokens)})
            </option>
          ))}
        </select>

        <select
          aria-label="按模型筛选"
          value={filter.model ?? ""}
          onChange={(e) =>
            onFilterChange({
              ...filter,
              model: e.target.value || undefined,
            })
          }
          className="h-7 max-w-52 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-700 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
        >
          <option value="">全部模型 ({filterOptions.models.length})</option>
          {filterOptions.models.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label} ({formatCompactTokens(item.totalTokens)})
            </option>
          ))}
        </select>

        <select
          aria-label="按项目筛选"
          value={filter.project ?? ""}
          onChange={(e) =>
            onFilterChange({
              ...filter,
              project: e.target.value || undefined,
            })
          }
          className="h-7 max-w-52 rounded-md border border-slate-200 bg-slate-50 px-2 text-xs text-slate-700 outline-none focus:border-emerald-500 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200"
        >
          <option value="">全部项目 ({filterOptions.projects.length})</option>
          {filterOptions.projects.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label} ({formatCompactTokens(item.totalTokens)})
            </option>
          ))}
        </select>

        {filter.sessionId && (
          <span className="inline-flex items-center gap-1 rounded-md border border-blue-200 bg-blue-50 px-2 py-0.5 text-xs text-blue-700 dark:border-blue-900 dark:bg-blue-950/60 dark:text-blue-300">
            会话：{filter.sessionId.slice(0, 14)}
            {filter.sessionId.length > 14 ? "…" : ""}
            <button
              type="button"
              aria-label="清除会话筛选"
              onClick={() =>
                onFilterChange({
                  ...filter,
                  sessionId: undefined,
                })
              }
            >
              <X className="h-3 w-3" />
            </button>
          </span>
        )}

        {hasScopedFilter && (
          <button
            type="button"
            onClick={() =>
              onFilterChange({
                preset: filter.preset === "custom" ? "7d" : filter.preset,
                search: filter.search,
              })
            }
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <FilterX className="h-3.5 w-3.5" />
            清除筛选
          </button>
        )}
      </div>
    </div>
  );
}
