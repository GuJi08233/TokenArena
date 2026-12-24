import {
  Activity,
  AlertCircle,
  Cpu,
  FolderGit2,
  ListFilter,
  MessagesSquare,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { DimensionStatsTable } from "../components/DimensionStatsTable";
import { RequestDetailDrawer } from "../components/RequestDetailDrawer";
import { RequestLogTable } from "../components/RequestLogTable";
import { SessionsTable } from "../components/SessionsTable";
import { ToolsProjectsView } from "../components/ToolsProjectsView";
import { UsageFilterBar } from "../components/UsageFilterBar";
import { UsageHeatmap } from "../components/UsageHeatmap";
import { UsageHero } from "../components/UsageHero";
import { UsageTrendChart } from "../components/UsageTrendChart";
import {
  getPricingStatus,
  queryUsageHeatmap,
  queryUsageOverview,
  refreshPricingCatalog,
} from "../lib/api";
import { formatTimeShort } from "../lib/format";
import type {
  BootstrapState,
  HeroMetric,
  PricingCatalogStatus,
  UsageFilter,
  UsageHeatmapResponse,
  UsageOverviewResponse,
} from "../types";

interface UsageAnalyticsPageProps {
  bootstrap: BootstrapState;
  refreshToken: number;
  onRefresh: () => Promise<void>;
  onAutoRefreshIntervalChange: (nextMs: number) => Promise<void>;
  onSyncNow: () => Promise<void>;
}

type DetailTab = "requests" | "sessions" | "models" | "tools";

const EMPTY_OVERVIEW: UsageOverviewResponse = {
  hasData: false,
  isHourly: false,
  generatedAt: null,
  rawRetentionDays: 90,
  summary: {
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    cacheHitRate: null,
    requestCount: 0,
    sessionCount: 0,
    activeDays: 0,
    avgTokensPerRequest: null,
    hasExactRequests: false,
    medianTps: null,
    speedIsEstimated: false,
    speedSampleCount: 0,
    medianTtftMs: null,
    ttftIsEstimated: false,
    ttftSampleCount: 0,
    avgDurationMs: null,
    timedRequestCount: 0,
    estimatedCostUsd: 0,
    inputCostUsd: 0,
    outputCostUsd: 0,
    cacheReadCostUsd: 0,
    cacheCreationCostUsd: 0,
    reasoningCostUsd: 0,
    cacheSavedUsd: 0,
    pricedTokens: 0,
  },
  trends: [],
  filterOptions: {
    tools: [],
    models: [],
    projects: [],
  },
};

export function UsageAnalyticsPage({
  bootstrap,
  refreshToken,
  onRefresh,
  onAutoRefreshIntervalChange,
  onSyncNow,
}: UsageAnalyticsPageProps) {
  const [filter, setFilter] = useState<UsageFilter>({ preset: "7d" });
  const [metric, setMetric] = useState<HeroMetric>("tokens");
  const [detailTab, setDetailTab] = useState<DetailTab>("requests");
  const [selectedRequestId, setSelectedRequestId] = useState<number | null>(
    null,
  );

  const [overview, setOverview] =
    useState<UsageOverviewResponse>(EMPTY_OVERVIEW);
  const [heatmap, setHeatmap] = useState<UsageHeatmapResponse | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(true);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [heatmapError, setHeatmapError] = useState<string | null>(null);
  const [pricingStatus, setPricingStatus] =
    useState<PricingCatalogStatus | null>(null);
  const [refreshingPricing, setRefreshingPricing] = useState(false);

  const uploadReady =
    bootstrap.desktopSettings.uploadEnabled && bootstrap.sharedConfig.hasApiKey;

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    void getPricingStatus()
      .then((status) => {
        if (active) setPricingStatus(status);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [refreshToken]);

  async function handleRefreshPricing() {
    if (refreshingPricing) return;
    setRefreshingPricing(true);
    try {
      const next = await refreshPricingCatalog();
      setPricingStatus(next);
    } catch {
      // Offline / unreachable catalog keeps existing cache silently.
    } finally {
      setRefreshingPricing(false);
    }
  }

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    setLoadingOverview(true);
    setOverviewError(null);
    void queryUsageOverview(filter)
      .then((res) => {
        if (active) {
          setOverview(res);
          setOverviewError(null);
        }
      })
      .catch((error) => {
        if (active) {
          setOverviewError(
            error instanceof Error ? error.message : String(error),
          );
        }
      })
      .finally(() => {
        if (active) setLoadingOverview(false);
      });
    return () => {
      active = false;
    };
  }, [filter, refreshToken]);

  useEffect(() => {
    if (refreshToken < 0) return;
    let active = true;
    setHeatmapError(null);
    void queryUsageHeatmap({
      preset: "all",
      source: filter.source,
      model: filter.model,
      project: filter.project,
      sessionId: filter.sessionId,
    })
      .then((res) => {
        if (active) {
          setHeatmap(res);
          setHeatmapError(null);
        }
      })
      .catch((error) => {
        if (active) {
          setHeatmapError(
            error instanceof Error ? error.message : String(error),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [
    filter.source,
    filter.model,
    filter.project,
    filter.sessionId,
    refreshToken,
  ]);

  return (
    <div className="space-y-3.5">
      <UsageFilterBar
        filter={filter}
        filterOptions={overview.filterOptions}
        lastRefreshedAt={bootstrap.lastRefreshedAt ?? overview.generatedAt}
        autoRefreshIntervalMs={bootstrap.desktopSettings.autoRefreshIntervalMs}
        scanRunning={bootstrap.scanRunning}
        syncRunning={bootstrap.syncRunning}
        uploadReady={uploadReady}
        onFilterChange={setFilter}
        onRefresh={onRefresh}
        onAutoRefreshIntervalChange={onAutoRefreshIntervalChange}
        onSyncNow={onSyncNow}
      />

      {overviewError && (
        <div className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span className="select-text">
            读取本地用量概览失败：{overviewError}
          </span>
        </div>
      )}

      {!overview.hasData && !loadingOverview && !overviewError ? (
        <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-200 bg-white text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Activity className="h-5 w-5 text-emerald-500" />
          <span>
            {bootstrap.scanRunning
              ? "正在首次构建本地请求级 SQLite 分析索引..."
              : "尚未生成本地分析索引，点击右上角「刷新数据」开始扫描"}
          </span>
        </div>
      ) : !overview.hasData && overviewError ? null : (
        <>
          <UsageHero
            summary={overview.summary}
            metric={metric}
            loading={loadingOverview && !overview.hasData}
            onMetricChange={setMetric}
          />

          <UsageHeatmap
            data={heatmap}
            metric={metric}
            error={heatmapError}
            isCustomRange={filter.preset === "custom"}
            onApplyDateRange={(startDate, endDate) =>
              setFilter((prev) => ({
                ...prev,
                preset: "custom",
                customStartDate: startDate,
                customEndDate: endDate,
              }))
            }
          />

          <UsageTrendChart
            points={overview.trends}
            isHourly={overview.isHourly}
            metric={metric}
          />

          <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-1">
                <SubTabButton
                  active={detailTab === "requests"}
                  onClick={() => setDetailTab("requests")}
                  icon={<ListFilter className="h-3.5 w-3.5" />}
                  label="请求明细"
                />
                <SubTabButton
                  active={detailTab === "sessions"}
                  onClick={() => setDetailTab("sessions")}
                  icon={<MessagesSquare className="h-3.5 w-3.5" />}
                  label="会话分析"
                />
                <SubTabButton
                  active={detailTab === "models"}
                  onClick={() => setDetailTab("models")}
                  icon={<Cpu className="h-3.5 w-3.5" />}
                  label="模型统计"
                />
                <SubTabButton
                  active={detailTab === "tools"}
                  onClick={() => setDetailTab("tools")}
                  icon={<FolderGit2 className="h-3.5 w-3.5" />}
                  label="工具与项目"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400 dark:text-slate-500">
                {pricingStatus && (
                  <button
                    type="button"
                    disabled={refreshingPricing}
                    onClick={() => void handleRefreshPricing()}
                    title={`价格源：${pricingStatus.sources.join(" + ")}${
                      pricingStatus.updatedAt
                        ? ` · 更新于 ${formatTimeShort(pricingStatus.updatedAt)}`
                        : " · 内置基线价格"
                    }（点击更新远程多源价格表）`}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] text-slate-500 transition-colors hover:border-emerald-300 hover:text-emerald-600 disabled:opacity-50 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-400 dark:hover:border-emerald-800 dark:hover:text-emerald-400"
                  >
                    <RefreshCw
                      className={`h-2.5 w-2.5 ${
                        refreshingPricing ? "animate-spin" : ""
                      }`}
                    />
                    价格库 {pricingStatus.modelCount.toLocaleString("en-US")}{" "}
                    模型
                  </button>
                )}
                <span>所有明细仅存本地，点击任意行可查看详情或下钻筛选</span>
              </div>
            </div>

            {detailTab === "requests" && (
              <RequestLogTable
                filter={filter}
                refreshToken={refreshToken}
                rawRetentionDays={overview.rawRetentionDays}
                onOpenDetail={(id) => setSelectedRequestId(id)}
              />
            )}

            {detailTab === "sessions" && (
              <SessionsTable
                filter={filter}
                refreshToken={refreshToken}
                onDrillDownSession={(session) => {
                  setFilter((prev) =>
                    session.sessionId
                      ? {
                          ...prev,
                          source: session.source,
                          sessionId: session.sessionId,
                        }
                      : {
                          ...prev,
                          source: session.source,
                          project: session.project,
                          sessionId: undefined,
                        },
                  );
                  setDetailTab("requests");
                }}
              />
            )}

            {detailTab === "models" && (
              <DimensionStatsTable
                dimension="model"
                filter={filter}
                refreshToken={refreshToken}
                onSelectKey={(model) =>
                  setFilter((prev) => ({
                    ...prev,
                    model: prev.model === model ? undefined : model,
                  }))
                }
              />
            )}

            {detailTab === "tools" && (
              <ToolsProjectsView
                filter={filter}
                refreshToken={refreshToken}
                onSelectTool={(source) =>
                  setFilter((prev) => ({
                    ...prev,
                    source: prev.source === source ? undefined : source,
                  }))
                }
                onSelectProject={(project) =>
                  setFilter((prev) => ({
                    ...prev,
                    project: prev.project === project ? undefined : project,
                  }))
                }
              />
            )}
          </section>
        </>
      )}

      <RequestDetailDrawer
        requestId={selectedRequestId}
        onClose={() => setSelectedRequestId(null)}
        onFilterSession={(sessionId, source) => {
          setFilter((prev) => ({ ...prev, source, sessionId }));
          setDetailTab("requests");
        }}
      />
    </div>
  );
}

function SubTabButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
        active
          ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
          : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}
