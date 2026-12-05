import { BarChart3, Settings } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  getBootstrapState,
  onStateChanged,
  onSyncProgress,
  onUsageUpdated,
  refreshUsage,
  saveDesktopSettings,
  showMainWindow,
  triggerSync,
} from "./lib/api";
import { formatCompactTokens } from "./lib/format";
import { SettingsPage } from "./pages/SettingsPage";
import { UsageAnalyticsPage } from "./pages/UsageAnalyticsPage";
import type {
  BootstrapState,
  SyncProgressEvent,
  ThemePreference,
} from "./types";

type NavTab = "analytics" | "settings";

const MIN_FOCUS_REFRESH_GAP_MS = 15_000;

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

  const bootstrapRef = useRef<BootstrapState | null>(null);
  bootstrapRef.current = bootstrap;
  const silentRefreshInFlightRef = useRef(false);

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
      try {
        await triggerSync(rebuild);
        await reloadBootstrap();
        setRefreshToken((n) => n + 1);
      } catch (error) {
        setActionError(error instanceof Error ? error.message : String(error));
        await reloadBootstrap();
      }
    },
    [reloadBootstrap],
  );

  useEffect(() => {
    let mounted = true;
    let initialRefreshTriggered = false;

    async function init() {
      try {
        const state = await getBootstrapState();
        if (!mounted) return;
        setBootstrap(state);
        applyThemeClass(state.desktopSettings.theme);
        await showMainWindow();

        const lastMs = state.lastRefreshedAt
          ? Date.parse(state.lastRefreshedAt)
          : Number.NaN;
        const staleOnOpen =
          state.desktopSettings.autoRefreshIntervalMs > 0 &&
          (Number.isNaN(lastMs) || Date.now() - lastMs >= 30_000);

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
              void reloadBootstrap();
              setRefreshToken((n) => n + 1);
            })
            .catch(() => {});
        }
      } catch {
        await showMainWindow();
      }
    }

    void init();

    const unlisteners: Array<() => void> = [];
    void onStateChanged(() => {
      void reloadBootstrap();
    }).then((unlisten) => unlisteners.push(unlisten));

    void onUsageUpdated(() => {
      void reloadBootstrap();
      setRefreshToken((n) => n + 1);
    }).then((unlisten) => unlisteners.push(unlisten));

    void onSyncProgress((ev) => {
      setSyncProgress(ev);
    }).then((unlisten) => unlisteners.push(unlisten));

    return () => {
      mounted = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [reloadBootstrap]);

  // Foreground-only auto-refresh: stops automatically when window closes to tray
  // (WebView2 is destroyed), and catches up cleanly on window focus/visibility return.
  const autoRefreshMs = bootstrap?.desktopSettings.autoRefreshIntervalMs ?? 0;
  useEffect(() => {
    if (autoRefreshMs <= 0) return;

    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        void runSilentRefresh();
      }
    }, autoRefreshMs);

    const handleResume = () => {
      if (document.visibilityState === "hidden") return;
      const lastIso = bootstrapRef.current?.lastRefreshedAt;
      const lastMs = lastIso ? Date.parse(lastIso) : Number.NaN;
      const threshold = Math.max(
        MIN_FOCUS_REFRESH_GAP_MS,
        Math.min(autoRefreshMs, 30_000),
      );
      if (Number.isNaN(lastMs) || Date.now() - lastMs >= threshold) {
        void runSilentRefresh();
      }
    };

    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("focus", handleResume);
    return () => {
      window.clearInterval(timer);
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

  const todayDisplay =
    bootstrap.todayTokens !== null
      ? `${formatCompactTokens(bootstrap.todayTokens)} tokens`
      : "待刷新";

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
      </header>

      <main className="mx-auto max-w-6xl px-5 py-4">
        {actionError && (
          <div className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            {actionError}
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
            onStateUpdated={(next) => setBootstrap(next)}
            onSyncNow={handleSyncNow}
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
