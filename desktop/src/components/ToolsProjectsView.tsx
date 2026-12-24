import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
} from "lucide-react";
import { useEffect, useState } from "react";
import { queryToolsStatus } from "../lib/api";
import { formatCompactTokens, formatHeroUsd } from "../lib/format";
import type { ToolStatusRow, UsageFilter } from "../types";
import { DimensionStatsTable } from "./DimensionStatsTable";

interface ToolsProjectsViewProps {
  filter: UsageFilter;
  refreshToken: number;
  onSelectTool: (source: string) => void;
  onSelectProject: (project: string) => void;
}

export function ToolsProjectsView({
  filter,
  refreshToken,
  onSelectTool,
  onSelectProject,
}: ToolsProjectsViewProps) {
  const [tools, setTools] = useState<ToolStatusRow[]>([]);
  const [toolsError, setToolsError] = useState<string | null>(null);
  const [showAllTools, setShowAllTools] = useState(false);

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    setToolsError(null);
    void queryToolsStatus()
      .then((res) => {
        if (active) {
          setTools(res);
          setToolsError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setToolsError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      active = false;
    };
  }, [refreshToken]);

  const detected = tools.filter((t) => t.detected);
  const undetected = tools.filter((t) => !t.detected);

  return (
    <div className="space-y-5">
      <div>
        <h4 className="mb-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
          按工具维度统计
        </h4>
        <DimensionStatsTable
          dimension="tool"
          filter={filter}
          refreshToken={refreshToken}
          onSelectKey={onSelectTool}
        />
      </div>

      <div>
        <h4 className="mb-2 text-xs font-semibold text-slate-800 dark:text-slate-200">
          按项目维度统计
        </h4>
        <DimensionStatsTable
          dimension="project"
          filter={filter}
          refreshToken={refreshToken}
          onSelectKey={onSelectProject}
        />
      </div>

      <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 dark:border-slate-800 dark:bg-slate-950/50">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowAllTools((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 hover:text-emerald-600 dark:text-slate-200 dark:hover:text-emerald-400"
          >
            {showAllTools ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            本机工具检测与缓存状态（已检测 {detected.length} / {tools.length}）
          </button>
          <span className="text-[11px] text-slate-400">
            与 CLI 共用 parse-cache 增量缓存
          </span>
        </div>

        {toolsError && (
          <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="select-text">
              查询工具检测状态失败：{toolsError}
            </span>
          </div>
        )}

        {showAllTools && (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {detected.map((tool) => (
                <button
                  key={tool.id}
                  type="button"
                  onClick={() => onSelectTool(tool.id)}
                  className="flex items-center justify-between rounded-lg border border-slate-200 bg-white px-3 py-2 text-left hover:border-emerald-400 dark:border-slate-800 dark:bg-slate-900"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      {tool.failed ? (
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                      ) : (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                      )}
                      <span className="truncate text-xs font-medium text-slate-800 dark:text-slate-200">
                        {tool.name}
                      </span>
                      {tool.cached && (
                        <span className="inline-flex items-center gap-0.5 rounded bg-slate-100 px-1 py-0.5 text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                          <Database className="h-2.5 w-2.5" />
                          缓存
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] tabular-nums text-slate-400">
                      {tool.requests} 请求 · {tool.sessions} 会话
                    </div>
                  </div>
                  <div className="ml-2 shrink-0 text-right tabular-nums">
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {formatCompactTokens(tool.totalTokens)}
                    </div>
                    {tool.estimatedCostUsd > 0 && (
                      <div className="text-[10px] font-medium text-teal-600 dark:text-teal-400">
                        ≈ {formatHeroUsd(tool.estimatedCostUsd)}
                      </div>
                    )}
                  </div>
                </button>
              ))}
            </div>

            {undetected.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {undetected.map((tool) => (
                  <span
                    key={tool.id}
                    className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-400 dark:border-slate-800 dark:bg-slate-900"
                  >
                    {tool.name}
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
