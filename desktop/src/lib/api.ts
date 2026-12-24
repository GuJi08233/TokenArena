import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  BootstrapState,
  DesktopSettings,
  DimensionStatRow,
  PricingCatalogStatus,
  RequestDetailResponse,
  RequestLogsResponse,
  SessionsResponse,
  SyncProgressEvent,
  ToolStatusRow,
  UpdateCheckResult,
  UpdateProgressEvent,
  UsageFilter,
  UsageHeatmapResponse,
  UsageOverviewResponse,
} from "../types";

export async function getBootstrapState(): Promise<BootstrapState> {
  return invoke<BootstrapState>("get_bootstrap_state");
}

export async function showMainWindow(): Promise<void> {
  return invoke("show_main_window");
}

export async function refreshUsage(): Promise<unknown> {
  return invoke("refresh_usage");
}

export async function triggerSync(rebuild = false): Promise<unknown> {
  return invoke("trigger_sync", { rebuild });
}

export async function verifyApiKey(
  apiKey?: string | null,
  apiUrl?: string | null,
): Promise<{ valid: boolean }> {
  return invoke<{ valid: boolean }>("verify_api_key", {
    apiKey: apiKey ?? null,
    apiUrl: apiUrl ?? null,
  });
}

export async function saveUploadConfig(input: {
  uploadEnabled: boolean;
  apiKey?: string | null;
  apiUrl: string;
  syncIntervalMs: number;
  clearApiKey?: boolean;
}): Promise<BootstrapState> {
  return invoke<BootstrapState>("save_upload_config", { input });
}

export async function saveDesktopSettings(
  input: Omit<
    DesktopSettings,
    "uploadEnabled" | "dismissedRebuildHintAt" | "dismissedUpdateVersion"
  > & {
    uploadEnabled?: boolean;
  },
): Promise<BootstrapState> {
  return invoke<BootstrapState>("save_desktop_settings", { input });
}

export async function dismissRebuildHint(
  detectedAt: string,
): Promise<BootstrapState> {
  return invoke<BootstrapState>("dismiss_rebuild_hint", { detectedAt });
}

export async function checkForUpdate(): Promise<UpdateCheckResult> {
  return invoke<UpdateCheckResult>("check_for_update");
}

export async function downloadAndInstallUpdate(
  infoOrVersion?: string | UpdateCheckResult,
): Promise<void> {
  const expectedVersion =
    typeof infoOrVersion === "string"
      ? infoOrVersion
      : (infoOrVersion?.latestVersion ?? null);
  return invoke("download_and_install_update", { expectedVersion });
}

export async function dismissUpdateVersion(
  version: string,
): Promise<BootstrapState> {
  return invoke<BootstrapState>("dismiss_update_version", { version });
}

export async function openExternalUrl(url: string): Promise<void> {
  return invoke("open_external_url", { url });
}

export async function openConfigDir(): Promise<void> {
  return invoke("open_config_dir");
}

export async function queryUsageOverview(
  filter: UsageFilter,
): Promise<UsageOverviewResponse> {
  return invoke<UsageOverviewResponse>("query_usage_overview", { filter });
}

export async function queryUsageHeatmap(
  filter: UsageFilter,
): Promise<UsageHeatmapResponse> {
  return invoke<UsageHeatmapResponse>("query_usage_heatmap", { filter });
}

export async function queryRequestLogs(params: {
  filter: UsageFilter;
  sortBy: string;
  sortDir: string;
  page: number;
  pageSize: number;
}): Promise<RequestLogsResponse> {
  return invoke<RequestLogsResponse>("query_request_logs", params);
}

export async function queryRequestDetail(
  id: number,
): Promise<RequestDetailResponse | null> {
  return invoke<RequestDetailResponse | null>("query_request_detail", { id });
}

export async function querySessions(params: {
  filter: UsageFilter;
  sortBy: string;
  sortDir: string;
  page: number;
  pageSize: number;
}): Promise<SessionsResponse> {
  return invoke<SessionsResponse>("query_sessions", params);
}

export async function queryDimensionStats(
  filter: UsageFilter,
  dimension: "model" | "tool" | "project",
): Promise<DimensionStatRow[]> {
  return invoke<DimensionStatRow[]>("query_dimension_stats", {
    filter,
    dimension,
  });
}

export async function queryToolsStatus(): Promise<ToolStatusRow[]> {
  return invoke<ToolStatusRow[]>("query_tools_status");
}

export async function getPricingStatus(): Promise<PricingCatalogStatus> {
  return invoke<PricingCatalogStatus>("get_pricing_status");
}

export async function refreshPricingCatalog(): Promise<PricingCatalogStatus> {
  return invoke<PricingCatalogStatus>("refresh_pricing_catalog");
}

export function onStateChanged(cb: () => void): Promise<UnlistenFn> {
  return listen("state-changed", () => cb());
}

export function onUsageUpdated(cb: () => void): Promise<UnlistenFn> {
  return listen("usage-updated", () => cb());
}

export function onSyncProgress(
  cb: (event: SyncProgressEvent) => void,
): Promise<UnlistenFn> {
  return listen<SyncProgressEvent>("sync-progress", (ev) => cb(ev.payload));
}

export function onUpdateProgress(
  cb: (event: UpdateProgressEvent) => void,
): Promise<UnlistenFn> {
  return listen<UpdateProgressEvent>("update-progress", (ev) => cb(ev.payload));
}

export function onTrayCheckUpdate(cb: () => void): Promise<UnlistenFn> {
  return listen("tray-check-update", () => cb());
}
