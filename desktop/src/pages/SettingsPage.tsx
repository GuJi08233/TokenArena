import {
  AlertCircle,
  CheckCircle2,
  CloudUpload,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  FolderOpen,
  KeyRound,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  openConfigDir,
  openExternalUrl,
  saveDesktopSettings,
  saveUploadConfig,
  verifyApiKey,
} from "../lib/api";
import { formatBytes, formatDateTime } from "../lib/format";
import type {
  BootstrapState,
  SyncProgressEvent,
  ThemePreference,
  UpdateCheckResult,
  UpdateProgressEvent,
} from "../types";

const RELEASES_FALLBACK_URL =
  "https://github.com/GuJi08233/TokenArena/releases/latest";
const RELEASE_NOTES_PREVIEW_CHARS = 280;

interface SettingsPageProps {
  bootstrap: BootstrapState;
  syncProgress: SyncProgressEvent | null;
  updateResult: UpdateCheckResult | null;
  updateCheckedAt: string | null;
  updateChecking: boolean;
  updateDownloading: boolean;
  updateProgress: UpdateProgressEvent | null;
  updateError: string | null;
  onStateUpdated: (next: BootstrapState) => void;
  onSyncNow: (rebuild?: boolean) => Promise<void>;
  onCheckForUpdate: () => Promise<void>;
  onInstallUpdate: () => Promise<void>;
}

const INTERVAL_OPTIONS = [
  { label: "5 分钟", value: 5 * 60_000 },
  { label: "15 分钟", value: 15 * 60_000 },
  { label: "30 分钟（默认）", value: 30 * 60_000 },
  { label: "60 分钟", value: 60 * 60_000 },
];

export function SettingsPage({
  bootstrap,
  syncProgress,
  updateResult,
  updateCheckedAt,
  updateChecking,
  updateDownloading,
  updateProgress,
  updateError,
  onStateUpdated,
  onSyncNow,
  onCheckForUpdate,
  onInstallUpdate,
}: SettingsPageProps) {
  const savedUploadEnabled = bootstrap.desktopSettings.uploadEnabled;
  const savedApiUrl = bootstrap.sharedConfig.apiUrl;
  const savedSyncIntervalMs = bootstrap.sharedConfig.syncIntervalMs;
  const savedHasApiKey = bootstrap.sharedConfig.hasApiKey;
  const savedMaskedApiKey = bootstrap.sharedConfig.maskedApiKey;

  const [uploadEnabled, setUploadEnabled] = useState(savedUploadEnabled);
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [apiUrl, setApiUrl] = useState(savedApiUrl);
  const [syncIntervalMs, setSyncIntervalMs] = useState(savedSyncIntervalMs);
  const [dirty, setDirty] = useState(false);

  const [verifying, setVerifying] = useState(false);
  const [savingDesktop, setSavingDesktop] = useState(false);
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const [expandedNotesTag, setExpandedNotesTag] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    if (dirty) return;
    setUploadEnabled(savedUploadEnabled);
    setApiUrl(savedApiUrl);
    setSyncIntervalMs(savedSyncIntervalMs);
    setApiKey("");
    setClearApiKey(false);
  }, [dirty, savedUploadEnabled, savedApiUrl, savedSyncIntervalMs]);

  const trimmedUrl =
    apiUrl.trim().replace(/\/+$/, "") || "https://token.yishiguji.com";
  const uploadReady = savedUploadEnabled && savedHasApiKey;

  async function handleOpenExternalUrl(url: string) {
    try {
      await openExternalUrl(url);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function handleOpenConfigDir() {
    try {
      await openConfigDir();
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function handleSaveUpload(
    nextUploadEnabled = uploadEnabled,
  ): Promise<boolean> {
    setFeedback(null);
    const trimmedKey = apiKey.trim();
    const willHaveKey = Boolean(trimmedKey) || (savedHasApiKey && !clearApiKey);

    if (nextUploadEnabled && !willHaveKey) {
      setFeedback({
        kind: "error",
        text: "开启定时上报前，请先填入有效的 API Key（ta_ 开头）。",
      });
      return false;
    }

    setVerifying(true);
    try {
      if (trimmedKey) {
        await verifyApiKey(trimmedKey, trimmedUrl);
      } else if (
        savedHasApiKey &&
        !clearApiKey &&
        (nextUploadEnabled || trimmedUrl !== savedApiUrl)
      ) {
        await verifyApiKey(null, trimmedUrl);
      }
      const next = await saveUploadConfig({
        uploadEnabled: nextUploadEnabled,
        apiKey: trimmedKey || null,
        apiUrl: trimmedUrl,
        syncIntervalMs,
        clearApiKey: !trimmedKey && clearApiKey,
      });
      onStateUpdated(next);
      setUploadEnabled(next.desktopSettings.uploadEnabled);
      setApiUrl(next.sharedConfig.apiUrl);
      setSyncIntervalMs(next.sharedConfig.syncIntervalMs);
      setApiKey("");
      setClearApiKey(false);
      setDirty(false);
      setFeedback({
        kind: "success",
        text: trimmedKey
          ? "API Key 校验通过并已保存到共享配置。"
          : next.sharedConfig.hasApiKey
            ? "配置已保存（已沿用当前保存的 API Key）。"
            : "已保存配置（当前为纯本地模式）。",
      });
      return true;
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      setVerifying(false);
    }
  }

  async function handleToggleUpload(checked: boolean) {
    const prevUploadEnabled = uploadEnabled;
    setUploadEnabled(checked);
    if (!checked) {
      setVerifying(true);
      setFeedback(null);
      try {
        const next = await saveDesktopSettings({
          uploadEnabled: false,
          autoStart: bootstrap.desktopSettings.autoStart,
          startMinimized: bootstrap.desktopSettings.startMinimized,
          closeToTray: bootstrap.desktopSettings.closeToTray,
          theme: bootstrap.desktopSettings.theme,
          paused: bootstrap.desktopSettings.paused,
          autoRefreshIntervalMs:
            bootstrap.desktopSettings.autoRefreshIntervalMs,
        });
        onStateUpdated(next);
        setFeedback({
          kind: "success",
          text: "已切换为纯本地模式，后台不再定时上报。",
        });
      } catch (error) {
        setUploadEnabled(prevUploadEnabled);
        setFeedback({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setVerifying(false);
      }
    } else if (apiKey.trim() || (savedHasApiKey && !clearApiKey)) {
      const ok = await handleSaveUpload(true);
      if (!ok) {
        setUploadEnabled(prevUploadEnabled);
      }
    } else {
      setDirty(true);
    }
  }

  async function updateDesktopPref(
    patch: Partial<{
      autoStart: boolean;
      startMinimized: boolean;
      closeToTray: boolean;
      theme: ThemePreference;
      paused: boolean;
      autoRefreshIntervalMs: number;
    }>,
  ) {
    setSavingDesktop(true);
    setFeedback(null);
    try {
      const next = await saveDesktopSettings({
        autoStart: patch.autoStart ?? bootstrap.desktopSettings.autoStart,
        startMinimized:
          patch.startMinimized ?? bootstrap.desktopSettings.startMinimized,
        closeToTray: patch.closeToTray ?? bootstrap.desktopSettings.closeToTray,
        theme: patch.theme ?? bootstrap.desktopSettings.theme,
        paused: patch.paused ?? bootstrap.desktopSettings.paused,
        autoRefreshIntervalMs:
          patch.autoRefreshIntervalMs ??
          bootstrap.desktopSettings.autoRefreshIntervalMs,
      });
      onStateUpdated(next);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setSavingDesktop(false);
    }
  }

  return (
    <div className="space-y-4">
      {feedback && (
        <div
          className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
            feedback.kind === "success"
              ? "border-emerald-200 bg-emerald-50 text-emerald-800 dark:border-emerald-900/70 dark:bg-emerald-950/50 dark:text-emerald-300"
              : "border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/50 dark:text-rose-300"
          }`}
        >
          {feedback.kind === "success" ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          ) : (
            <AlertCircle className="h-4 w-4 shrink-0" />
          )}
          <span className="select-text">{feedback.text}</span>
        </div>
      )}

      <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <CloudUpload className="h-4 w-4 text-emerald-500" />
              数据上报与云端同步（可选）
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              无需登录账号，仅使用 API Key 即可增量上报至服务端与 CLI
              共用配置。关闭时完全离线运行。
            </p>
          </div>
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
            <input
              type="checkbox"
              checked={uploadEnabled}
              disabled={verifying}
              onChange={(e) => void handleToggleUpload(e.target.checked)}
              className="h-4 w-4 rounded accent-emerald-600"
            />
            开启定时上报
          </label>
        </div>

        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-300">
          <span className="font-semibold text-emerald-600 dark:text-emerald-400">
            本地与上传隐私边界：
          </span>
          逐条请求明细、明文项目路径与原始 Session ID 仅保存在本机{" "}
          <code className="font-mono">desktop-analytics.sqlite</code>
          ；云端上报严格沿用 CLI 脱敏策略，仅上传 30
          分钟聚合桶与哈希后的项目/会话标识。
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <div className="mb-1 flex items-center justify-between gap-2">
              <label
                htmlFor="desktop-api-key"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                API Key
              </label>
              {savedHasApiKey && !clearApiKey && !apiKey.trim() && (
                <div className="flex items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                  <span className="font-mono">
                    已保存 {savedMaskedApiKey ?? "ta_••••"}
                  </span>
                  <button
                    type="button"
                    disabled={verifying}
                    onClick={() => {
                      setClearApiKey(true);
                      setApiKey("");
                      setDirty(true);
                    }}
                    className="text-rose-600 hover:underline disabled:opacity-50 dark:text-rose-400"
                  >
                    清除已保存密钥
                  </button>
                </div>
              )}
              {clearApiKey && (
                <div className="flex items-center gap-2 text-[11px] text-amber-600 dark:text-amber-400">
                  <span>保存后将清除已保存密钥</span>
                  <button
                    type="button"
                    disabled={verifying}
                    onClick={() => setClearApiKey(false)}
                    className="text-emerald-600 hover:underline disabled:opacity-50 dark:text-emerald-400"
                  >
                    撤销
                  </button>
                </div>
              )}
            </div>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <KeyRound className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-400" />
                <input
                  id="desktop-api-key"
                  type={showKey ? "text" : "password"}
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    if (clearApiKey && e.target.value.trim()) {
                      setClearApiKey(false);
                    }
                    setDirty(true);
                  }}
                  placeholder={
                    savedHasApiKey && !clearApiKey
                      ? savedMaskedApiKey
                        ? `已保存 ${savedMaskedApiKey}（留空保持不变，输入新值将替换）`
                        : "已保存 API Key（留空保持不变，输入新值将替换）"
                      : "ta_..."
                  }
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pr-9 pl-8 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
                />
                <button
                  type="button"
                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  title={showKey ? "隐藏 API Key" : "显示 API Key"}
                  onClick={() => setShowKey((prev) => !prev)}
                  className="absolute top-2 right-2.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                >
                  {showKey ? (
                    <EyeOff className="h-3.5 w-3.5" />
                  ) : (
                    <Eye className="h-3.5 w-3.5" />
                  )}
                </button>
              </div>
              <button
                type="button"
                disabled={verifying}
                onClick={() => void handleSaveUpload(uploadEnabled)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {verifying ? "校验中..." : "校验并保存"}
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="desktop-api-url"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              服务端地址
            </label>
            <input
              id="desktop-api-url"
              type="url"
              value={apiUrl}
              onChange={(e) => {
                setApiUrl(e.target.value);
                setDirty(true);
              }}
              placeholder="https://token.yishiguji.com"
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            />
          </div>

          <div>
            <label
              htmlFor="desktop-sync-interval"
              className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
            >
              自动上报间隔
            </label>
            <select
              id="desktop-sync-interval"
              value={syncIntervalMs}
              onChange={(e) => {
                setSyncIntervalMs(Number(e.target.value));
                setDirty(true);
              }}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 outline-none focus:border-emerald-500 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100"
            >
              {INTERVAL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {uploadReady && (
          <div className="mt-4 space-y-3 border-t border-slate-100 pt-3 dark:border-slate-800">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="space-y-0.5 text-slate-600 dark:text-slate-300">
                <div>
                  同步状态：
                  <span className="font-medium">
                    {bootstrap.syncRunning
                      ? "同步中"
                      : bootstrap.syncState.status}
                  </span>
                  {bootstrap.syncState.lastSource && (
                    <span className="ml-1.5 text-slate-400">
                      ({bootstrap.syncState.lastSource})
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-400">
                  上次成功：{formatDateTime(bootstrap.syncState.lastSuccessAt)}
                  {bootstrap.syncState.lastResult &&
                    ` · ${bootstrap.syncState.lastResult.buckets} buckets / ${bootstrap.syncState.lastResult.sessions} sessions`}
                </div>
                {bootstrap.syncState.lastError && (
                  <div className="select-text text-[11px] text-rose-500">
                    错误：{bootstrap.syncState.lastError}
                  </div>
                )}
                <div className="text-[11px] text-slate-400">
                  「重建快照」会以本机完整日志覆盖本设备云端记录，仅在升级解析器、项目归属变更或
                  Web 端出现叠加偏差时推荐按需执行，不建议本机日志不全时使用。
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={bootstrap.syncRunning}
                  onClick={() => void onSyncNow(false)}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {bootstrap.syncRunning ? "同步中..." : "立即上报"}
                </button>

                {!confirmRebuild ? (
                  <button
                    type="button"
                    disabled={bootstrap.syncRunning}
                    onClick={() => setConfirmRebuild(true)}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    重建快照
                  </button>
                ) : (
                  <div className="inline-flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={bootstrap.syncRunning}
                      onClick={() => {
                        setConfirmRebuild(false);
                        void onSyncNow(true);
                      }}
                      className="rounded-lg bg-amber-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-amber-500"
                    >
                      确认覆盖远端快照
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmRebuild(false)}
                      className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs text-slate-500 dark:border-slate-700"
                    >
                      取消
                    </button>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() =>
                    void handleOpenExternalUrl(`${trimmedUrl}/leaderboard`)
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  查看线上排行榜
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void handleOpenExternalUrl(`${trimmedUrl}/usage`)
                  }
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  线上个人主页
                </button>
              </div>
            </div>

            {bootstrap.syncRunning && syncProgress && (
              <div className="rounded-lg bg-slate-50 p-2.5 text-xs dark:bg-slate-950">
                {syncProgress.type === "stage" ? (
                  <span className="text-slate-600 dark:text-slate-300">
                    阶段：{syncProgress.stage}
                    {syncProgress.message ? ` · ${syncProgress.message}` : ""}
                  </span>
                ) : (
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] tabular-nums text-slate-500">
                      <span>
                        上传批次 {syncProgress.batch}/
                        {syncProgress.totalBatches}
                      </span>
                      <span>
                        {formatBytes(syncProgress.sentBytes)} /{" "}
                        {formatBytes(syncProgress.totalBytes)}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        style={{
                          width: `${
                            syncProgress.totalBytes > 0
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (syncProgress.sentBytes /
                                      syncProgress.totalBytes) *
                                      100,
                                  ),
                                )
                              : 100
                          }%`,
                        }}
                        className="h-full bg-emerald-500 transition-all"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
          轻量常驻与系统偏好
        </h3>
        <div className="mt-3 space-y-2.5 text-xs">
          <label className="flex items-center justify-between gap-4">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">
                开机自动启动
              </div>
              <div className="text-[11px] text-slate-400">
                写入当前用户开机启动项，无需管理员权限与黑终端窗口
              </div>
            </div>
            <input
              type="checkbox"
              checked={bootstrap.desktopSettings.autoStart}
              disabled={savingDesktop}
              onChange={(e) =>
                void updateDesktopPref({ autoStart: e.target.checked })
              }
              className="h-4 w-4 rounded accent-emerald-600"
            />
          </label>

          <label className="flex items-center justify-between gap-4">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">
                开机自启时静默隐藏到托盘
              </div>
              <div className="text-[11px] text-slate-400">
                不创建界面进程，仅在右下角托盘轻量驻留
              </div>
            </div>
            <input
              type="checkbox"
              checked={bootstrap.desktopSettings.startMinimized}
              disabled={savingDesktop}
              onChange={(e) =>
                void updateDesktopPref({ startMinimized: e.target.checked })
              }
              className="h-4 w-4 rounded accent-emerald-600"
            />
          </label>

          <label className="flex items-center justify-between gap-4">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">
                关闭窗口时最小化到托盘（轻量内存模式）
              </div>
              <div className="text-[11px] text-slate-400">
                关闭主窗口后自动销毁 WebView 渲染进程以释放内存，点击托盘秒开
              </div>
            </div>
            <input
              type="checkbox"
              checked={bootstrap.desktopSettings.closeToTray}
              disabled={savingDesktop}
              onChange={(e) =>
                void updateDesktopPref({ closeToTray: e.target.checked })
              }
              className="h-4 w-4 rounded accent-emerald-600"
            />
          </label>

          <div className="flex items-center justify-between gap-4 pt-1">
            <div>
              <div className="font-medium text-slate-800 dark:text-slate-200">
                本地用量自动刷新间隔
              </div>
              <div className="text-[11px] text-slate-400">
                窗口打开时按所选间隔增量刷新；最小化到托盘后在后台持续刷新（最低每
                1 分钟），设为关闭则停止
              </div>
            </div>
            <select
              aria-label="本地用量自动刷新间隔"
              value={bootstrap.desktopSettings.autoRefreshIntervalMs}
              disabled={savingDesktop}
              onChange={(e) =>
                void updateDesktopPref({
                  autoRefreshIntervalMs: Number(e.target.value),
                })
              }
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
            >
              <option value={0}>关闭（仅手动）</option>
              <option value={15_000}>每 15 秒</option>
              <option value={30_000}>每 30 秒</option>
              <option value={60_000}>每 1 分钟（默认）</option>
              <option value={5 * 60_000}>每 5 分钟</option>
            </select>
          </div>

          <div className="flex items-center justify-between gap-4 pt-1">
            <div className="font-medium text-slate-800 dark:text-slate-200">
              界面主题
            </div>
            <select
              aria-label="界面主题"
              value={bootstrap.desktopSettings.theme}
              disabled={savingDesktop}
              onChange={(e) =>
                void updateDesktopPref({
                  theme: e.target.value as ThemePreference,
                })
              }
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs text-slate-800 dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
            >
              <option value="system">跟随系统</option>
              <option value="light">浅色</option>
              <option value="dark">深色</option>
            </select>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3 text-[11px] text-slate-400 dark:border-slate-800">
          <div className="select-text truncate">
            共享配置文件：{bootstrap.sharedConfig.configPath}
          </div>
          <button
            type="button"
            onClick={() => void handleOpenConfigDir()}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-slate-200 px-2.5 py-1 text-xs text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            打开配置目录
          </button>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <Download className="h-4 w-4 text-emerald-500" />
              版本与更新
            </h3>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
              <span>
                当前版本{" "}
                <code className="font-mono font-medium text-slate-700 dark:text-slate-200">
                  v{bootstrap.appVersion}
                </code>
              </span>
              <span>·</span>
              {updateDownloading ? (
                <span className="text-emerald-600 dark:text-emerald-400">
                  {updateProgress?.message ?? "正在下载并安装更新..."}
                </span>
              ) : updateChecking ? (
                <span className="text-slate-600 dark:text-slate-300">
                  正在检查更新...
                </span>
              ) : updateError ? (
                <span className="text-rose-600 dark:text-rose-400">
                  检查或更新失败
                </span>
              ) : updateResult?.hasUpdate ? (
                <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300">
                  发现新版本 v{updateResult.latestVersion}
                </span>
              ) : updateResult ? (
                <span className="text-emerald-600 dark:text-emerald-400">
                  当前已是最新版本
                  {updateCheckedAt
                    ? `（检查于 ${formatDateTime(updateCheckedAt)}）`
                    : ""}
                </span>
              ) : (
                <span>尚未检查</span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={updateChecking || updateDownloading}
              onClick={() => void onCheckForUpdate()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${updateChecking ? "animate-spin" : ""}`}
              />
              {updateChecking ? "检查中..." : "检查更新"}
            </button>
            {!updateResult?.hasUpdate && (
              <button
                type="button"
                onClick={() =>
                  void handleOpenExternalUrl(
                    updateResult?.releaseUrl ?? RELEASES_FALLBACK_URL,
                  )
                }
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                打开 GitHub Releases
              </button>
            )}
          </div>
        </div>

        {updateError && (
          <div className="mt-3 flex flex-wrap items-start justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs text-rose-800 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="select-text leading-relaxed">{updateError}</span>
            </div>
            <button
              type="button"
              onClick={() =>
                void handleOpenExternalUrl(
                  updateResult?.releaseUrl ?? RELEASES_FALLBACK_URL,
                )
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-300 bg-white/80 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-200 dark:hover:bg-rose-900/60"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              打开 GitHub Releases
            </button>
          </div>
        )}

        {updateDownloading && !updateResult?.hasUpdate && (
          <div className="mt-3 space-y-1.5 rounded-lg border border-emerald-200/80 bg-emerald-50/50 p-3 text-xs dark:border-emerald-900/60 dark:bg-emerald-950/30">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-emerald-900 dark:text-emerald-200">
              <span>{updateProgress?.message ?? "正在后台下载更新..."}</span>
              <span>
                {updateProgress?.totalBytes
                  ? `${formatBytes(updateProgress.downloadedBytes)} / ${formatBytes(updateProgress.totalBytes)}`
                  : updateProgress && updateProgress.downloadedBytes > 0
                    ? formatBytes(updateProgress.downloadedBytes)
                    : ""}
                {updateProgress?.percent != null
                  ? ` · ${updateProgress.percent}%`
                  : ""}
              </span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-emerald-200/80 dark:bg-emerald-900/70">
              <div
                style={{
                  width: `${updateProgress?.percent ?? 35}%`,
                }}
                className={`h-full bg-emerald-500 transition-all ${
                  updateProgress?.percent == null ? "animate-pulse" : ""
                }`}
              />
            </div>
          </div>
        )}

        {updateResult?.hasUpdate && (
          <div className="mt-3 space-y-3 rounded-lg border border-emerald-200/80 bg-emerald-50/50 p-3 dark:border-emerald-900/60 dark:bg-emerald-950/30">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-emerald-900 dark:text-emerald-200">
                  {updateResult.tagName}
                </span>
                {updateResult.publishedAt && (
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    发布于 {formatDateTime(updateResult.publishedAt)}
                  </span>
                )}
                {updateResult.installerSize && (
                  <span className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                    · {formatBytes(updateResult.installerSize)}
                  </span>
                )}
              </div>
              {bootstrap.desktopSettings.dismissedUpdateVersion ===
                updateResult.latestVersion && (
                <span className="text-[11px] text-slate-400">
                  已忽略顶部横幅提示
                </span>
              )}
            </div>

            {updateResult.releaseNotes && (
              <div className="rounded-md border border-slate-200/80 bg-white/80 px-3 py-2 text-[11px] leading-relaxed text-slate-700 dark:border-slate-800 dark:bg-slate-950/70 dark:text-slate-300">
                <div className="select-text whitespace-pre-wrap break-words">
                  {expandedNotesTag === updateResult.tagName ||
                  updateResult.releaseNotes.length <=
                    RELEASE_NOTES_PREVIEW_CHARS
                    ? updateResult.releaseNotes
                    : `${updateResult.releaseNotes.slice(0, RELEASE_NOTES_PREVIEW_CHARS).trimEnd()}...`}
                </div>
                {updateResult.releaseNotes.length >
                  RELEASE_NOTES_PREVIEW_CHARS && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedNotesTag((prev) =>
                        prev === updateResult.tagName
                          ? null
                          : updateResult.tagName,
                      )
                    }
                    className="mt-1.5 text-[11px] font-medium text-emerald-700 hover:underline dark:text-emerald-400"
                  >
                    {expandedNotesTag === updateResult.tagName
                      ? "收起更新说明"
                      : "展开完整更新说明"}
                  </button>
                )}
              </div>
            )}

            {!updateResult.canAutoInstall && updateResult.unavailableReason && (
              <div className="rounded-md border border-amber-200 bg-amber-50/90 px-2.5 py-2 text-[11px] text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
                {updateResult.unavailableReason}
              </div>
            )}

            {updateDownloading && updateProgress && (
              <div className="space-y-1.5 rounded-md bg-white/90 p-2.5 text-xs dark:bg-slate-950/80">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-slate-600 dark:text-slate-300">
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
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                  <div
                    style={{
                      width: `${updateProgress.percent ?? 35}%`,
                    }}
                    className={`h-full bg-emerald-500 transition-all ${
                      updateProgress.percent == null ? "animate-pulse" : ""
                    }`}
                  />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {updateResult.canAutoInstall && (
                <button
                  type="button"
                  disabled={updateDownloading || updateChecking}
                  onClick={() => void onInstallUpdate()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {updateDownloading ? "正在下载并安装..." : "下载并安装"}
                </button>
              )}
              <button
                type="button"
                onClick={() =>
                  void handleOpenExternalUrl(updateResult.releaseUrl)
                }
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                打开 GitHub Releases
              </button>
            </div>

            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              内置更新仅从 GitHub 官方发布源下载并执行 SHA-256
              完整性校验，校验通过后自动启动安装向导并优雅退出当前应用。
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
