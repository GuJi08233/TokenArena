import {
  AlertTriangle,
  BarChart3,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  Settings,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkForUpdate,
  dismissRebuildHint,
  dismissUpdateVersion,
  downloadAndInstallUpdate,
  getBootstrapState,
  onStateChanged,
  onSyncProgress,
  onTrayCheckUpdate,
  onUpdateProgress,
  onUsageUpdated,
  openExternalUrl,
  refreshUsage,
  saveDesktopSettings,
  showMainWindow,
  triggerSync,
} from "./lib/api";
import { formatBytes, formatCompactTokens, formatHeroUsd } from "./lib/format";
import { SettingsPage } from "./pages/SettingsPage";
import { UsageAnalyticsPage } from "./pages/UsageAnalyticsPage";
import type {
  BootstrapState,
  SyncProgressEvent,
  ThemePreference,
  UpdateCheckResult,
  UpdateProgressEvent,
} from "./types";

type NavTab = "analytics" | "settings";

const MIN_FOCUS_REFRESH_GAP_MS = 15_000;
const BACKGROUND_MIN_SCAN_INTERVAL_MS = 60_000;
const STARTUP_UPDATE_CHECK_DELAY_MS = 3_000;

function applyThemeClass(pref: ThemePreference): void {
  const root = document.documentElement;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark = pref === "dark" || (pref === "system" && prefersDark);
  root.classList.toggle("dark", isDark);
}

export function App() {
  const [tab, setTab] = useState<NavTab>("analytics");
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [syncProgress, setSyncProgress] = useState<SyncProgressEvent | null>(
    null,
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmBannerRebuild, setConfirmBannerRebuild] = useState(false);

  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(
    null,
  );
  const [updateCheckedAt, setUpdateCheckedAt] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateDownloading, setUpdateDownloading] = useState(false);
  const [updateProgress, setUpdateProgress] =
    useState<UpdateProgressEvent | null>(null);

  const bootstrapRef = useRef<BootstrapState | null>(null);
  bootstrapRef.current = bootstrap;
  const silentRefreshInFlightRef = useRef(false);
  const updateCheckingRef = useRef(false);
  const updateDownloadingRef = useRef(false);
  const startupUpdateCheckedRef = useRef(false);

  const reloadBootstrap = useCallback(async () => {
    const next = await getBootstrapState();
    setBootstrap(next);
    return next;
  }, []);

  const runSilentRefresh = useCallback(async () => {
    const cur = bootstrapRef.current;
    if (
      silentRefreshInFlightRef.current ||
      cur?.scanRunning ||
      cur?.syncRunning
    ) {
      return;
    }
    silentRefreshInFlightRef.current = true;
    try {
      await refreshUsage();
      await reloadBootstrap();
      setRefreshToken((n) => n + 1);
    } catch {
      // Quiet background refresh ignores concurrent scan conflicts or transient errors.
    } finally {
      silentRefreshInFlightRef.current = false;
    }
  }, [reloadBootstrap]);

  const handleRefresh = useCallback(async () => {
    setActionError(null);
    try {
      await refreshUsage();
      await reloadBootstrap();
      setRefreshToken((n) => n + 1);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, [reloadBootstrap]);

  const handleAutoRefreshIntervalChange = useCallback(
    async (nextIntervalMs: number) => {
      const cur = bootstrapRef.current;
      if (!cur) return;
      try {
        const next = await saveDesktopSettings({
          autoStart: cur.desktopSettings.autoStart,
          startMinimized: cur.desktopSettings.startMinimized,
          closeToTray: cur.desktopSettings.closeToTray,
          theme: cur.desktopSettings.theme,
          paused: cur.desktopSettings.paused,
          autoRefreshIntervalMs: nextIntervalMs,
        });
        setBootstrap(next);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    },
    [],
  );

  const handleSyncNow = useCallback(
    async (rebuild = false) => {
      setActionError(null);
      setSyncProgress(null);
      setConfirmBannerRebuild(false);
      try {
        await triggerSync(rebuild);
        await reloadBootstrap();
        setRefreshToken((n) => n + 1);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
        try {
          await reloadBootstrap();
        } catch {
          // Ignore follow-up bootstrap reload failure after surfacing the sync error.
        }
      }
    },
    [reloadBootstrap],
  );

  const handleOpenExternalUrl = useCallback(async (url: string) => {
    setActionError(null);
    try {
      await openExternalUrl(url);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const handleDismissRebuildHint = useCallback(async (detectedAt: string) => {
    try {
      const next = await dismissRebuildHint(detectedAt);
      setBootstrap(next);
      setConfirmBannerRebuild(false);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  const handleCheckForUpdate = useCallback(async (silent = false) => {
    if (updateCheckingRef.current || updateDownloadingRef.current) {
      return;
    }
    startupUpdateCheckedRef.current = true;
    updateCheckingRef.current = true;
    setUpdateChecking(true);
    if (!silent) {
      setUpdateError(null);
    }
    try {
      const result = await checkForUpdate();
      setUpdateResult(result);
      setUpdateCheckedAt(new Date().toISOString());
      setUpdateError(null);
    } catch (error) {
      if (!silent) {
        setUpdateError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      updateCheckingRef.current = false;
      setUpdateChecking(false);
    }
  }, []);

  const handleInstallUpdate = useCallback(
    async (target?: UpdateCheckResult | null) => {
      if (updateDownloadingRef.current) {
        return;
      }
      const info = target ?? updateResult;
      updateDownloadingRef.current = true;
      setUpdateDownloading(true);
      setUpdateError(null);
      setUpdateProgress({
        phase: "fetching_checksum",
        downloadedBytes: 0,
        totalBytes: info?.installerSize ?? null,
        percent: null,
        message: "正在准备下载更新...",
      });
      try {
        await downloadAndInstallUpdate(info ?? undefined);
      } catch (error) {
        updateDownloadingRef.current = false;
        setUpdateDownloading(false);
        const message = error instanceof Error ? error.message : String(error);
        setUpdateError(message);
        setUpdateProgress({
          phase: "error",
          downloadedBytes: 0,
          totalBytes: info?.installerSize ?? null,
          percent: null,
          message,
        });
      }
    },
    [updateResult],
  );

  const handleDismissUpdateVersion = useCallback(async (version: string) => {
    try {
      const next = await dismissUpdateVersion(version);
      setBootstrap(next);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    let initialRefreshTriggered = false;
    const unlisteners: Array<() => void> = [];

    const registerListener = async (promise: Promise<() => void>) => {
      const unlisten = await promise;
      if (!mounted) {
        unlisten();
      } else {
        unlisteners.push(unlisten);
      }
    };

    async function init() {
      try {
        await Promise.all([
          registerListener(
            onStateChanged(() => {
              void reloadBootstrap().catch(() => {});
            }),
          ),
          registerListener(
            onUsageUpdated(() => {
              void reloadBootstrap().catch(() => {});
              setRefreshToken((n) => n + 1);
            }),
          ),
          registerListener(
            onSyncProgress((ev) => {
              setSyncProgress(ev);
            }),
          ),
          registerListener(
            onUpdateProgress((ev) => {
              setUpdateProgress(ev);
              if (ev.phase === "error") {
                updateDownloadingRef.current = false;
                setUpdateDownloading(false);
                setUpdateError(ev.message);
              } else {
                startupUpdateCheckedRef.current = true;
                updateDownloadingRef.current = true;
                setUpdateDownloading(true);
                setUpdateError(null);
              }
            }),
          ),
          registerListener(
            onTrayCheckUpdate(() => {
              startupUpdateCheckedRef.current = true;
              setTab("settings");
              if (!updateDownloadingRef.current) {
                void handleCheckForUpdate(false);
              }
            }),
          ),
        ]);

        const state = await getBootstrapState();
        if (!mounted) return;
        setBootstrap(state);
        if (state.updateInProgress) {
          startupUpdateCheckedRef.current = true;
          updateDownloadingRef.current = true;
          setUpdateDownloading(true);
        }
        applyThemeClass(state.desktopSettings.theme);
        await showMainWindow();

        const lastMs = state.lastRefreshedAt
          ? Date.parse(state.lastRefreshedAt)
          : Number.NaN;
        const openStaleThresholdMs = Math.min(
          state.desktopSettings.autoRefreshIntervalMs,
          BACKGROUND_MIN_SCAN_INTERVAL_MS,
        );
        const staleOnOpen =
          state.desktopSettings.autoRefreshIntervalMs > 0 &&
          (Number.isNaN(lastMs) || Date.now() - lastMs >= openStaleThresholdMs);

        if (
          (state.todayTokens === null || staleOnOpen) &&
          !state.scanRunning &&
          !state.syncRunning &&
          !initialRefreshTriggered
        ) {
          initialRefreshTriggered = true;
          void refreshUsage()
            .then(() => {
              if (!mounted) return;
              void reloadBootstrap().catch(() => {});
              setRefreshToken((n) => n + 1);
            })
            .catch(() => {});
        }
      } catch {
        if (mounted) {
          await showMainWindow();
        }
      }
    }

    void init();

    return () => {
      mounted = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [reloadBootstrap, handleCheckForUpdate]);

  // Perform one silent, non-blocking update check shortly after startup.
  const bootstrapLoaded = bootstrap !== null;
  useEffect(() => {
    if (!bootstrapLoaded || startupUpdateCheckedRef.current) return;
    const timer = window.setTimeout(() => {
      if (startupUpdateCheckedRef.current) return;
      startupUpdateCheckedRef.current = true;
      void handleCheckForUpdate(true);
    }, STARTUP_UPDATE_CHECK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [bootstrapLoaded, handleCheckForUpdate]);

  // Background Rust scheduler maintains >= 60s refreshes even when closed to tray.
  // Keep a foreground interval only for sub-minute cadences (15s/30s) while visible,
  // and catch up cleanly on window focus/visibility return when stale.
  const autoRefreshMs = bootstrap?.desktopSettings.autoRefreshIntervalMs ?? 0;
  useEffect(() => {
    if (autoRefreshMs <= 0) return;

    const timer =
      autoRefreshMs < BACKGROUND_MIN_SCAN_INTERVAL_MS
        ? window.setInterval(() => {
            if (document.visibilityState === "hidden") return;
            const lastIso = bootstrapRef.current?.lastRefreshedAt;
            const lastMs = lastIso ? Date.parse(lastIso) : Number.NaN;
            const freshnessGap = Math.max(5_000, autoRefreshMs - 2_000);
            if (Number.isNaN(lastMs) || Date.now() - lastMs >= freshnessGap) {
              void runSilentRefresh();
            }
          }, autoRefreshMs)
        : null;

    const handleResume = () => {
      if (document.visibilityState === "hidden") return;
      const lastIso = bootstrapRef.current?.lastRefreshedAt;
      const lastMs = lastIso ? Date.parse(lastIso) : Number.NaN;
      const threshold = Math.max(
        MIN_FOCUS_REFRESH_GAP_MS,
        Math.min(autoRefreshMs, BACKGROUND_MIN_SCAN_INTERVAL_MS),
      );
      if (Number.isNaN(lastMs) || Date.now() - lastMs >= threshold) {
        void runSilentRefresh();
      }
    };

    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("focus", handleResume);
    return () => {
      if (timer !== null) {
        window.clearInterval(timer);
      }
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("focus", handleResume);
    };
  }, [autoRefreshMs, runSilentRefresh]);

  useEffect(() => {
    const pref = bootstrap?.desktopSettings.theme ?? "system";
    applyThemeClass(pref);
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyThemeClass(pref);
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [bootstrap?.desktopSettings.theme]);

  if (!bootstrap) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 text-xs text-slate-500 dark:bg-slate-950 dark:text-slate-400">
        正在加载 TokenArena...
      </div>
    );
  }

  const todayCostPart =
    bootstrap.todayTokens !== null &&
    bootstrap.todayTokens > 0 &&
    bootstrap.todayCostUsd != null &&
    bootstrap.todayCostUsd > 0
      ? ` · ≈ ${formatHeroUsd(bootstrap.todayCostUsd)}`
      : "";
  const todayDisplay =
    bootstrap.todayTokens !== null
      ? `${formatCompactTokens(bootstrap.todayTokens)} tokens${todayCostPart}`
      : "待刷新";

  const activeRebuildHint =
    bootstrap.desktopSettings.uploadEnabled &&
    bootstrap.sharedConfig.hasApiKey &&
    bootstrap.syncState.pendingRebuildHint &&
    bootstrap.syncState.pendingRebuildHint.detectedAt !==
      bootstrap.desktopSettings.dismissedRebuildHintAt
      ? bootstrap.syncState.pendingRebuildHint
      : null;

  const activeUpdateBanner =
    updateResult?.hasUpdate &&
    (updateDownloading ||
      updateResult.latestVersion !==
        bootstrap.desktopSettings.dismissedUpdateVersion)
      ? updateResult
      : null;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 px-5 py-2.5 backdrop-blur-sm dark:border-slate-800 dark:bg-slate-900/95">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-slate-900 text-xs font-bold text-emerald-400 dark:bg-emerald-500/15">
              T
            </div>
            <div>
              <div className="text-sm font-semibold leading-none">
                TokenArena
              </div>
              <div className="mt-0.5 text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                今日消耗 {todayDisplay}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {updateDownloading ? (
              <button
                type="button"
                onClick={() => setTab("settings")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
              >
                <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                {updateProgress?.percent != null
                  ? `更新中 ${updateProgress.percent}%`
                  : "更新中..."}
              </button>
            ) : updateResult?.hasUpdate ? (
              <button
                type="button"
                onClick={() => setTab("settings")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-xs font-medium text-emerald-700 hover:bg-emerald-100 dark:border-emerald-800/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
              >
                <Download className="h-3.5 w-3.5" />
                发现 v{updateResult.latestVersion}
              </button>
            ) : (
              <button
                type="button"
                title="检查更新"
                disabled={updateChecking}
                onClick={() => {
                  setTab("settings");
                  void handleCheckForUpdate(false);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px] text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:opacity-60 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <RefreshCw
                  className={`h-3 w-3 ${updateChecking ? "animate-spin" : ""}`}
                />
                v{bootstrap.appVersion}
              </button>
            )}

            <nav className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5 dark:bg-slate-800/80">
              <TabButton
                active={tab === "analytics"}
                onClick={() => setTab("analytics")}
                icon={<BarChart3 className="h-3.5 w-3.5" />}
                label="本地用量"
              />
              <TabButton
                active={tab === "settings"}
                onClick={() => setTab("settings")}
                icon={<Settings className="h-3.5 w-3.5" />}
                label="设置与上报"
              />
            </nav>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-5 py-4">
        {actionError && (
          <div className="mb-3 select-text rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            {actionError}
          </div>
        )}

        {activeUpdateBanner && (
          <div className="mb-3 rounded-xl border border-emerald-200 bg-emerald-50/90 px-3.5 py-2.5 text-xs text-emerald-950 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <Download className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div className="min-w-0 leading-relaxed">
                  <span className="font-semibold">
                    发现新版本 {activeUpdateBanner.tagName}
                  </span>
                  <span className="ml-1.5 text-emerald-800/80 dark:text-emerald-300/80">
                    （当前 v{bootstrap.appVersion}
                    {activeUpdateBanner.installerSize
                      ? ` · 安装包约 ${formatBytes(activeUpdateBanner.installerSize)}`
                      : ""}
                    ）
                  </span>
                  {!activeUpdateBanner.canAutoInstall &&
                    activeUpdateBanner.unavailableReason && (
                      <div className="mt-0.5 text-[11px] text-amber-800 dark:text-amber-300">
                        {activeUpdateBanner.unavailableReason}
                      </div>
                    )}
                </div>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {activeUpdateBanner.canAutoInstall && (
                  <button
                    type="button"
                    disabled={updateDownloading}
                    onClick={() => void handleInstallUpdate(activeUpdateBanner)}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Download className="h-3.5 w-3.5" />
                    {updateDownloading ? "更新中..." : "立即更新"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    void handleOpenExternalUrl(activeUpdateBanner.releaseUrl)
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-white/70 px-2.5 py-1 text-xs text-emerald-900 hover:bg-emerald-100/80 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200 dark:hover:bg-emerald-900/50"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  查看发布页
                </button>
                <button
                  type="button"
                  disabled={updateDownloading}
                  onClick={() =>
                    void handleDismissUpdateVersion(
                      activeUpdateBanner.latestVersion,
                    )
                  }
                  className="rounded-lg border border-emerald-300/80 px-2 py-1 text-xs text-emerald-800 hover:bg-emerald-100/80 disabled:opacity-50 dark:border-emerald-800/80 dark:text-emerald-300 dark:hover:bg-emerald-900/40"
                >
                  忽略此版本
                </button>
              </div>
            </div>

            {updateDownloading && updateProgress && (
              <div className="mt-2 space-y-1 border-t border-emerald-200/70 pt-2 dark:border-emerald-900/60">
                <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums text-emerald-800 dark:text-emerald-300">
                  <span>{updateProgress.message}</span>
                  <span>
                    {updateProgress.totalBytes
                      ? `${formatBytes(updateProgress.downloadedBytes)} / ${formatBytes(updateProgress.totalBytes)}`
                      : updateProgress.downloadedBytes > 0
                        ? formatBytes(updateProgress.downloadedBytes)
                        : ""}
                    {updateProgress.percent != null
                      ? ` · ${updateProgress.percent}%`
                      : ""}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-emerald-200/80 dark:bg-emerald-900/70">
                  <div
                    style={{
                      width: `${updateProgress.percent ?? 35}%`,
                    }}
                    className={`h-full bg-emerald-600 transition-all dark:bg-emerald-400 ${
                      updateProgress.percent == null ? "animate-pulse" : ""
                    }`}
                  />
                </div>
              </div>
            )}

            {updateError && !updateDownloading && (
              <div className="mt-2 select-text rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-300">
                {updateError}
              </div>
            )}
          </div>
        )}

        {activeRebuildHint && (
          <div className="mb-3 flex flex-wrap items-start justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/90 px-3.5 py-2.5 text-xs text-amber-950 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <div className="leading-relaxed">
                <span className="font-semibold">
                  检测到云端快照可能存在旧数据叠加：
                </span>
                近期增量同步发现{" "}
                <span className="font-mono font-semibold">
                  {activeRebuildHint.removedBuckets}
                </span>{" "}
                个旧聚合桶
                {activeRebuildHint.removedSessions > 0
                  ? `（及 ${activeRebuildHint.removedSessions} 条旧会话）`
                  : ""}
                已变更为新归属（常见于版本升级后项目名由{" "}
                <code className="font-mono">unknown</code> 更新为真实项目）。
                普通增量同步默认保留云端历史以避免误删，若确认本机日志完整，建议执行一次「重建云端快照」以校准
                Web 端统计。
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {!confirmBannerRebuild ? (
                <button
                  type="button"
                  disabled={bootstrap.syncRunning}
                  onClick={() => setConfirmBannerRebuild(true)}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {bootstrap.syncRunning ? "同步中..." : "重建云端快照"}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={bootstrap.syncRunning}
                    onClick={() => void handleSyncNow(true)}
                    className="rounded-lg bg-amber-700 px-2.5 py-1 text-xs font-medium text-white hover:bg-amber-600 disabled:opacity-50"
                  >
                    确认覆盖远端快照
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmBannerRebuild(false)}
                    className="rounded-lg border border-amber-300 px-2 py-1 text-xs text-amber-800 hover:bg-amber-100 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-900/40"
                  >
                    取消
                  </button>
                </>
              )}
              <button
                type="button"
                title="暂不处理"
                aria-label="暂不处理"
                onClick={() =>
                  void handleDismissRebuildHint(activeRebuildHint.detectedAt)
                }
                className="rounded-md p-1 text-amber-700/80 hover:bg-amber-200/60 hover:text-amber-950 dark:text-amber-400/80 dark:hover:bg-amber-900/50 dark:hover:text-amber-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {tab === "analytics" && (
          <UsageAnalyticsPage
            bootstrap={bootstrap}
            refreshToken={refreshToken}
            onRefresh={handleRefresh}
            onAutoRefreshIntervalChange={handleAutoRefreshIntervalChange}
            onSyncNow={() => handleSyncNow(false)}
          />
        )}

        {tab === "settings" && (
          <SettingsPage
            bootstrap={bootstrap}
            syncProgress={syncProgress}
            updateResult={updateResult}
            updateCheckedAt={updateCheckedAt}
            updateChecking={updateChecking}
            updateDownloading={updateDownloading}
            updateProgress={updateProgress}
            updateError={updateError}
            onStateUpdated={(next) => setBootstrap(next)}
            onSyncNow={handleSyncNow}
            onCheckForUpdate={() => handleCheckForUpdate(false)}
            onInstallUpdate={() => handleInstallUpdate(updateResult)}
          />
        )}
      </main>
    </div>
  );
}

function TabButton({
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
      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
        active
          ? "bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-slate-100"
          : "text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200"
      }`}
    >
      {icon}
      {label}
    </button>
  );
}
