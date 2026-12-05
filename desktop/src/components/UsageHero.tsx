import { ChevronDown } from "lucide-react";
import { useId, useState } from "react";
import {
  formatCompactTokens,
  formatExactTokens,
  formatHitRate,
  formatLatencyMs,
  formatTps,
} from "../lib/format";
import type { HeroMetric, OverviewSummary } from "../types";

interface UsageHeroProps {
  summary: OverviewSummary;
  metric: HeroMetric;
  loading: boolean;
  onMetricChange: (metric: HeroMetric) => void;
}

export function UsageHero({
  summary,
  metric,
  loading,
  onMetricChange,
}: UsageHeroProps) {
  const [expanded, setExpanded] = useState(false);
  const breakdownId = useId();

  const outputPlusReasoning = summary.outputTokens + summary.reasoningTokens;
  const outputShare =
    summary.totalTokens > 0
      ? ((outputPlusReasoning / summary.totalTokens) * 100).toFixed(1)
      : "0.0";

  const cells: Array<{
    id: HeroMetric;
    label: string;
    value: string;
    sub: string;
    title?: string;
    accentClass: string;
  }> = [
    {
      id: "tokens",
      label: "真实消耗 Tokens",
      value: loading ? "…" : formatCompactTokens(summary.totalTokens),
      sub: `活跃 ${summary.activeDays} 天 · 输出占 ${outputShare}%`,
      title: `精确总计 ${formatExactTokens(summary.totalTokens)} tokens`,
      accentClass: "bg-emerald-500",
    },
    {
      id: "requests",
      label: "总请求数",
      value: loading
        ? "…"
        : summary.hasExactRequests
          ? summary.requestCount.toLocaleString("en-US")
          : "—",
      sub:
        summary.avgTokensPerRequest != null
          ? `均值 ${formatCompactTokens(summary.avgTokensPerRequest)}/req · ${summary.sessionCount} 会话`
          : `${summary.sessionCount} 会话（90 天窗口内统计）`,
      accentClass: "bg-emerald-500",
    },
    {
      id: "hitRate",
      label: "缓存命中率",
      value: loading ? "…" : formatHitRate(summary.cacheHitRate),
      sub: `命中 ${formatCompactTokens(summary.cachedTokens)} / 写入 ${formatCompactTokens(summary.cacheCreationTokens)}`,
      accentClass: "bg-emerald-500",
    },
    {
      id: "speed",
      label: "生成速率 (中位)",
      value: loading
        ? "…"
        : formatTps(summary.medianTps, summary.speedIsEstimated),
      sub:
        summary.speedSampleCount > 0
          ? `${summary.speedSampleCount.toLocaleString("en-US")} 条样本 · ${
              summary.speedIsEstimated ? "日志估算" : "原生计时"
            }`
          : "当前筛选暂无速率样本",
      title:
        summary.speedSampleCount > 0
          ? `基于 ${summary.speedSampleCount} 条有效请求的中位解码速率（排除极短输出与突发短窗）`
          : "当前筛选范围内无带有效耗时与输出的请求",
      accentClass: "bg-sky-500",
    },
    {
      id: "ttft",
      label: "首字延迟 (TTFT)",
      value: loading
        ? "…"
        : formatLatencyMs(summary.medianTtftMs, summary.ttftIsEstimated),
      sub:
        summary.avgDurationMs != null
          ? `平均耗时 ${formatLatencyMs(summary.avgDurationMs)} · ${summary.timedRequestCount.toLocaleString("en-US")} 条计时`
          : summary.ttftSampleCount > 0
            ? `${summary.ttftSampleCount.toLocaleString("en-US")} 条首字样本`
            : "当前筛选暂无耗时样本",
      title:
        summary.ttftSampleCount > 0
          ? `中位首字延迟（${summary.ttftSampleCount} 条样本${summary.ttftIsEstimated ? "，含日志估算" : "，原生计时"}）`
          : "当前筛选范围内无首字延迟数据",
      accentClass: "bg-amber-500",
    },
  ];

  return (
    <section className="relative rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
      <div className="grid grid-cols-2 divide-x divide-y divide-slate-100 overflow-hidden rounded-t-xl lg:grid-cols-5 lg:divide-y-0 dark:divide-slate-800">
        {cells.map((cell) => {
          const selected = metric === cell.id;
          return (
            <button
              key={cell.id}
              type="button"
              onClick={() => onMetricChange(cell.id)}
              title={cell.title}
              aria-pressed={selected}
              className={`group relative flex min-w-0 flex-col items-start px-4 pt-3 pb-4 text-left transition-colors ${
                selected
                  ? "bg-emerald-50/35 dark:bg-emerald-950/20"
                  : "hover:bg-slate-50/80 dark:hover:bg-slate-800/40"
              }`}
            >
              <span
                className={`text-xs ${
                  selected
                    ? "font-medium text-slate-900 dark:text-slate-100"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                {cell.label}
              </span>
              <span className="mt-1 truncate text-xl font-bold tracking-tight tabular-nums text-slate-900 xl:text-2xl dark:text-slate-50">
                {cell.value}
              </span>
              <span className="mt-0.5 w-full truncate text-[11px] tabular-nums text-slate-400 dark:text-slate-500">
                {cell.sub}
              </span>
              {selected && (
                <span
                  className={`absolute right-0 bottom-0 left-0 h-0.5 ${cell.accentClass}`}
                />
              )}
            </button>
          );
        })}
      </div>

      {/* cc-switch style smooth collapsible token composition strip */}
      <div
        id={breakdownId}
        className={`grid transition-[grid-template-rows] duration-200 ease-out ${
          expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
        }`}
      >
        <div className="min-h-0 overflow-hidden rounded-b-xl">
          <div className="grid grid-cols-2 gap-2 border-t border-slate-100 bg-slate-50/70 px-4 pt-3 pb-4 sm:grid-cols-5 dark:border-slate-800 dark:bg-slate-950/50">
            <SubMetric
              label="新增输入 (Input)"
              value={formatCompactTokens(summary.inputTokens)}
              exact={formatExactTokens(summary.inputTokens)}
              dotClass="bg-emerald-500"
            />
            <SubMetric
              label="输出 (Output)"
              value={formatCompactTokens(summary.outputTokens)}
              exact={formatExactTokens(summary.outputTokens)}
              dotClass="bg-blue-500"
            />
            <SubMetric
              label="缓存写入 (Write)"
              value={formatCompactTokens(summary.cacheCreationTokens)}
              exact={formatExactTokens(summary.cacheCreationTokens)}
              dotClass="bg-orange-400"
            />
            <SubMetric
              label="缓存命中 (Read)"
              value={formatCompactTokens(summary.cachedTokens)}
              exact={formatExactTokens(summary.cachedTokens)}
              dotClass="bg-amber-500"
            />
            <SubMetric
              label="推理 (Reasoning)"
              value={formatCompactTokens(summary.reasoningTokens)}
              exact={formatExactTokens(summary.reasoningTokens)}
              dotClass="bg-violet-500"
            />
          </div>
        </div>
      </div>

      {/* Centered floating circular toggle straddling the bottom border (cc-switch style) */}
      <button
        type="button"
        aria-label={expanded ? "收起五类 Token 明细" : "展开五类 Token 明细"}
        aria-expanded={expanded}
        aria-controls={breakdownId}
        title={expanded ? "收起五类 Token 明细" : "展开五类 Token 明细"}
        onClick={() => setExpanded((prev) => !prev)}
        className="absolute bottom-0 left-1/2 z-10 inline-flex h-6 w-6 -translate-x-1/2 translate-y-1/2 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 shadow-xs transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
      >
        <ChevronDown
          className={`h-3.5 w-3.5 transition-transform duration-200 ${
            expanded ? "rotate-180" : ""
          }`}
        />
      </button>
    </section>
  );
}

function SubMetric({
  label,
  value,
  exact,
  dotClass,
}: {
  label: string;
  value: string;
  exact: string;
  dotClass: string;
}) {
  return (
    <div title={exact} className="min-w-0">
      <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
        <span className={`h-2 w-2 shrink-0 rounded-xs ${dotClass}`} />
        <span className="truncate">{label}</span>
      </div>
      <div className="mt-0.5 text-sm font-semibold tabular-nums text-slate-800 dark:text-slate-200">
        {value}
      </div>
    </div>
  );
}
