import { AlertCircle, Check, Copy, Filter, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { queryRequestDetail } from "../lib/api";
import {
  formatCompactTokens,
  formatExactTokens,
  formatExactUsd,
  formatHitRate,
  formatLatencyMs,
  formatLogFullTime,
  formatSpeedExcludeReason,
  formatTps,
  formatUsd,
} from "../lib/format";
import type { RequestDetailResponse, RequestLogItem } from "../types";

interface RequestDetailDrawerProps {
  requestId: number | null;
  onClose: () => void;
  onFilterSession: (sessionId: string, source: string) => void;
}

function formatMsWithDetail(ms: number | null, estimated: boolean): string {
  if (ms == null) return "—";
  const friendly = formatLatencyMs(ms, estimated);
  if (ms >= 1000) {
    return `${friendly} (${ms.toLocaleString("en-US")}ms)`;
  }
  return friendly;
}

export function RequestDetailDrawer({
  requestId,
  onClose,
  onFilterSession,
}: RequestDetailDrawerProps) {
  const titleId = useId();
  const [detail, setDetail] = useState<RequestDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (requestId == null) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [requestId, onClose]);

  useEffect(() => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedKey(null);
    if (requestId == null) {
      setDetail(null);
      setError(null);
      return;
    }
    let active = true;
    setLoading(true);
    setError(null);
    void queryRequestDetail(requestId)
      .then((res) => {
        if (active) {
          setDetail(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setDetail(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [requestId]);

  if (requestId == null) return null;

  async function copyField(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      // Clipboard unavailable.
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-slate-950/40 backdrop-blur-[1px]">
      <button
        type="button"
        aria-label="关闭详情抽屉"
        onClick={onClose}
        className="flex-1 cursor-default border-0 bg-transparent p-0"
      />
      <aside
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900"
      >
        <header className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div>
            <h3
              id={titleId}
              className="text-sm font-semibold text-slate-900 dark:text-slate-100"
            >
              请求明细详情
            </h3>
            <p className="text-[11px] text-slate-400">
              仅存储在本地 SQLite，绝不上传至服务端
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          {loading ? (
            <div className="py-12 text-center text-slate-400">
              加载请求详情...
            </div>
          ) : error ? (
            <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="select-text">加载请求详情失败：{error}</span>
            </div>
          ) : !detail ? (
            <div className="py-12 text-center text-slate-400">
              未找到该请求记录
            </div>
          ) : (
            <>
              <section className="space-y-1.5">
                <h4 className="font-semibold text-slate-800 dark:text-slate-200">
                  请求元数据
                </h4>
                <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                  <DetailRow
                    label="时间"
                    value={formatLogFullTime(detail.request.tsMs)}
                    mono
                  />
                  <DetailRow label="工具" value={detail.request.toolName} />
                  <DetailRow
                    label="模型"
                    value={detail.request.model}
                    mono
                    copied={copiedKey === "model"}
                    onCopy={() => void copyField("model", detail.request.model)}
                  />
                  <DetailRow
                    label="本地项目"
                    value={detail.request.project}
                    mono
                    copied={copiedKey === "project"}
                    onCopy={() =>
                      void copyField("project", detail.request.project)
                    }
                  />
                  <DetailRow
                    label="Session ID"
                    value={detail.request.sessionId ?? "—"}
                    mono
                    copied={copiedKey === "sid"}
                    onCopy={
                      detail.request.sessionId
                        ? () =>
                            void copyField(
                              "sid",
                              detail.request.sessionId ?? "",
                            )
                        : undefined
                    }
                  />
                </div>
              </section>

              <PerformanceSection request={detail.request} />

              <section className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <h4 className="font-semibold text-slate-800 dark:text-slate-200">
                    Token 与花费拆解
                  </h4>
                  {detail.request.matchedModel && (
                    <span className="rounded bg-teal-50 px-1.5 py-0.5 font-mono text-[10px] text-teal-700 dark:bg-teal-950/60 dark:text-teal-300">
                      {detail.request.matchedModel}
                      {detail.request.priceProvider
                        ? ` · ${detail.request.priceProvider}`
                        : ""}
                    </span>
                  )}
                </div>
                <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                  <DetailRow
                    label="新增输入 (Input)"
                    value={`${formatExactTokens(detail.request.inputTokens)}${
                      detail.request.inputCostUsd != null
                        ? ` (${formatExactUsd(detail.request.inputCostUsd)})`
                        : ""
                    }`}
                    mono
                  />
                  <DetailRow
                    label="输出 (Output)"
                    value={`${formatExactTokens(detail.request.outputTokens)}${
                      detail.request.outputCostUsd != null
                        ? ` (${formatExactUsd(detail.request.outputCostUsd)})`
                        : ""
                    }`}
                    mono
                  />
                  <DetailRow
                    label="缓存写入 (Cache Write)"
                    value={`${formatExactTokens(
                      detail.request.cacheCreationTokens,
                    )}${
                      detail.request.cacheCreationCostUsd != null
                        ? ` (${formatExactUsd(detail.request.cacheCreationCostUsd)})`
                        : ""
                    }`}
                    mono
                  />
                  <DetailRow
                    label="缓存命中 (Cache Read)"
                    value={`${formatExactTokens(detail.request.cachedTokens)}${
                      detail.request.cacheReadCostUsd != null
                        ? ` (${formatExactUsd(detail.request.cacheReadCostUsd)})`
                        : ""
                    }`}
                    mono
                  />
                  <DetailRow
                    label="推理 (Reasoning)"
                    value={`${formatExactTokens(
                      detail.request.reasoningTokens,
                    )}${
                      detail.request.reasoningCostUsd != null
                        ? ` (${formatExactUsd(detail.request.reasoningCostUsd)})`
                        : ""
                    }`}
                    mono
                  />
                  <DetailRow
                    label="总消耗 (Total)"
                    value={formatExactTokens(detail.request.totalTokens)}
                    mono
                    strong
                  />
                  <DetailRow
                    label="预估花费 (USD)"
                    value={
                      detail.request.estimatedCostUsd != null
                        ? formatExactUsd(detail.request.estimatedCostUsd)
                        : "未匹配价格"
                    }
                    mono
                    accentClass={
                      detail.request.estimatedCostUsd != null
                        ? "font-semibold text-teal-600 dark:text-teal-400"
                        : "text-slate-400"
                    }
                  />
                  <DetailRow
                    label="缓存命中率"
                    value={formatHitRate(detail.request.cacheHitRate)}
                    mono
                  />
                </div>
              </section>

              {detail.sessionSummary &&
                (() => {
                  const summary = detail.sessionSummary;
                  return (
                    <section className="space-y-2">
                      <div className="flex items-center justify-between">
                        <h4 className="font-semibold text-slate-800 dark:text-slate-200">
                          所属会话上下文
                        </h4>
                        <button
                          type="button"
                          onClick={() => {
                            onFilterSession(
                              summary.sessionId,
                              detail.request.source,
                            );
                            onClose();
                          }}
                          className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                        >
                          <Filter className="h-3 w-3" />
                          筛选此会话全部请求
                        </button>
                      </div>
                      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
                        <DetailRow
                          label="会话请求数"
                          value={`${summary.requestCount} 次`}
                          mono
                        />
                        <DetailRow
                          label="会话总 Tokens"
                          value={`${formatCompactTokens(summary.totalTokens)} (${formatExactTokens(summary.totalTokens)})`}
                          mono
                        />
                        <DetailRow
                          label="会话预估花费"
                          value={
                            summary.estimatedCostUsd != null
                              ? `${formatUsd(summary.estimatedCostUsd)} (${formatExactUsd(summary.estimatedCostUsd)})`
                              : "—"
                          }
                          mono
                          accentClass={
                            summary.estimatedCostUsd != null
                              ? "font-semibold text-teal-600 dark:text-teal-400"
                              : undefined
                          }
                        />
                        <DetailRow
                          label="会话中位速率"
                          value={formatTps(
                            summary.medianTps,
                            summary.speedIsEstimated,
                          )}
                          mono
                        />
                        <DetailRow
                          label="会话中位首字"
                          value={formatLatencyMs(
                            summary.medianTtftMs,
                            summary.ttftIsEstimated,
                          )}
                          mono
                        />
                        <DetailRow
                          label="累计模型耗时"
                          value={
                            summary.totalDurationMs > 0
                              ? formatLatencyMs(summary.totalDurationMs)
                              : "—"
                          }
                          mono
                        />
                        <DetailRow
                          label="时间跨度"
                          value={`${formatLogFullTime(summary.firstTsMs)} → ${formatLogFullTime(summary.lastTsMs)}`}
                          mono
                        />
                        <DetailRow
                          label="涉及模型"
                          value={summary.models.join(", ") || "—"}
                          mono
                        />
                      </div>
                    </section>
                  );
                })()}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}

function PerformanceSection({ request }: { request: RequestLogItem }) {
  const genTokens = request.outputTokens + request.reasoningTokens;
  const hasBar =
    request.durationMs != null &&
    request.durationMs > 0 &&
    request.ttftMs != null &&
    request.decodeMs != null;
  const ttftPct = hasBar
    ? Math.max(
        0,
        Math.min(
          100,
          Math.round(((request.ttftMs ?? 0) / (request.durationMs ?? 1)) * 100),
        ),
      )
    : 0;
  const decodePct = hasBar ? Math.max(0, 100 - ttftPct) : 0;

  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between">
        <h4 className="font-semibold text-slate-800 dark:text-slate-200">
          性能与耗时拆解
        </h4>
        <span
          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
            request.durationMs == null
              ? "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400"
              : request.timingEstimated
                ? "bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                : "bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
          }`}
        >
          {request.durationMs == null
            ? "无耗时日志"
            : request.timingEstimated
              ? "日志时间戳估算 (≈)"
              : "原生精确计时"}
        </span>
      </div>

      {hasBar && (
        <div className="space-y-1 rounded-lg border border-slate-200 bg-slate-50/70 p-2.5 dark:border-slate-800 dark:bg-slate-950/50">
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
            <div
              style={{ width: `${ttftPct}%` }}
              className="h-full bg-amber-500"
            />
            <div
              style={{ width: `${decodePct}%` }}
              className="h-full bg-sky-500"
            />
          </div>
          <div className="flex items-center justify-between text-[10px] tabular-nums text-slate-500 dark:text-slate-400">
            <span className="flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-amber-500" />
              TTFT {formatLatencyMs(request.ttftMs, request.timingEstimated)} (
              {ttftPct}%)
            </span>
            <span className="flex items-center gap-1">
              <span className="h-2 w-2 rounded-xs bg-sky-500" />
              Decode{" "}
              {formatLatencyMs(request.decodeMs, request.timingEstimated)} (
              {decodePct}%)
            </span>
          </div>
        </div>
      )}

      <div className="divide-y divide-slate-100 rounded-lg border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
        <DetailRow
          label="生成速率"
          value={formatTps(request.tps, request.speedIsEstimated)}
          mono
          accentClass={
            request.tps != null
              ? "font-semibold text-sky-600 dark:text-sky-400"
              : undefined
          }
        />
        {request.tps == null && request.speedExcludeReason && (
          <div className="bg-slate-50/70 px-3 py-1.5 text-[11px] text-slate-500 dark:bg-slate-950/40 dark:text-slate-400">
            说明：{formatSpeedExcludeReason(request.speedExcludeReason)}
          </div>
        )}
        <DetailRow
          label="首字延迟 (TTFT)"
          value={formatMsWithDetail(request.ttftMs, request.timingEstimated)}
          mono
        />
        <DetailRow
          label="流式生成 (Decode)"
          value={formatMsWithDetail(request.decodeMs, request.timingEstimated)}
          mono
        />
        <DetailRow
          label="总耗时 (Duration)"
          value={formatMsWithDetail(
            request.durationMs,
            request.timingEstimated,
          )}
          mono
        />
        <DetailRow
          label="有效生成 Tokens"
          value={`${formatExactTokens(genTokens)} (Out ${formatCompactTokens(request.outputTokens)} + Reason ${formatCompactTokens(request.reasoningTokens)})`}
          mono
        />
      </div>
    </section>
  );
}

function DetailRow({
  label,
  value,
  mono = false,
  strong = false,
  accentClass,
  copied = false,
  onCopy,
}: {
  label: string;
  value: string;
  mono?: boolean;
  strong?: boolean;
  accentClass?: string;
  copied?: boolean;
  onCopy?: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2">
      <span className="shrink-0 text-slate-500 dark:text-slate-400">
        {label}
      </span>
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          title={value}
          className={`truncate text-right tabular-nums ${
            mono ? "font-mono text-[11px]" : ""
          } ${
            accentClass ??
            (strong
              ? "font-semibold text-emerald-600 dark:text-emerald-400"
              : "text-slate-800 dark:text-slate-200")
          }`}
        >
          {value}
        </span>
        {onCopy && (
          <button
            type="button"
            aria-label={`复制${label}`}
            onClick={onCopy}
            className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            {copied ? (
              <Check className="h-3 w-3 text-emerald-500" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        )}
      </div>
    </div>
  );
}
