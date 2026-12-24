export type UsageRangePreset =
  | "today"
  | "24h"
  | "7d"
  | "14d"
  | "30d"
  | "all"
  | "custom";

export type HeroMetric =
  | "tokens"
  | "cost"
  | "requests"
  | "hitRate"
  | "speed"
  | "ttft";

export interface UsageFilter {
  preset: UsageRangePreset;
  customStartDate?: string;
  customEndDate?: string;
  source?: string;
  model?: string;
  project?: string;
  sessionId?: string;
  search?: string;
}

export interface OverviewSummary {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  cacheHitRate: number | null;
  requestCount: number;
  sessionCount: number;
  activeDays: number;
  avgTokensPerRequest: number | null;
  hasExactRequests: boolean;
  medianTps: number | null;
  speedIsEstimated: boolean;
  speedSampleCount: number;
  medianTtftMs: number | null;
  ttftIsEstimated: boolean;
  ttftSampleCount: number;
  avgDurationMs: number | null;
  timedRequestCount: number;
  estimatedCostUsd: number;
  inputCostUsd: number;
  outputCostUsd: number;
  cacheReadCostUsd: number;
  cacheCreationCostUsd: number;
  reasoningCostUsd: number;
  cacheSavedUsd: number;
  pricedTokens: number;
}

export interface TrendPoint {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  requests: number;
  hitRate: number | null;
  medianTps: number | null;
  speedIsEstimated: boolean;
  speedSampleCount: number;
  medianTtftMs: number | null;
  ttftIsEstimated: boolean;
  avgDurationMs: number | null;
  estimatedCostUsd: number;
  inputCostUsd: number;
  outputCostUsd: number;
  cacheCostUsd: number;
  reasoningCostUsd: number;
}

export interface FilterOptionItem {
  value: string;
  label: string;
  totalTokens: number;
}

export interface FilterOptions {
  tools: FilterOptionItem[];
  models: FilterOptionItem[];
  projects: FilterOptionItem[];
}

export interface UsageOverviewResponse {
  hasData: boolean;
  isHourly: boolean;
  generatedAt: string | null;
  rawRetentionDays: number;
  summary: OverviewSummary;
  trends: TrendPoint[];
  filterOptions: FilterOptions;
}

export interface HeatmapDay {
  date: string;
  tokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  requests: number;
  hitRate: number | null;
  estimatedCostUsd: number;
}

export interface UsageHeatmapResponse {
  from: string;
  to: string;
  days: HeatmapDay[];
}

export interface RequestLogItem {
  id: number;
  tsMs: number;
  source: string;
  toolName: string;
  model: string;
  project: string;
  sessionId: string | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  durationMs: number | null;
  ttftMs: number | null;
  decodeMs: number | null;
  timingEstimated: boolean;
  tps: number | null;
  speedIsEstimated: boolean;
  speedExcludeReason: string | null;
  estimatedCostUsd: number | null;
  inputCostUsd: number | null;
  outputCostUsd: number | null;
  cacheReadCostUsd: number | null;
  cacheCreationCostUsd: number | null;
  reasoningCostUsd: number | null;
  matchedModel: string | null;
  priceProvider: string | null;
}

export interface RequestLogsResponse {
  items: RequestLogItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface RequestSessionSummary {
  sessionId: string;
  requestCount: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  firstTsMs: number;
  lastTsMs: number;
  models: string[];
  medianTps: number | null;
  speedIsEstimated: boolean;
  medianTtftMs: number | null;
  ttftIsEstimated: boolean;
  totalDurationMs: number;
  estimatedCostUsd: number | null;
}

export interface RequestDetailResponse {
  request: RequestLogItem;
  sessionSummary: RequestSessionSummary | null;
}

export interface SessionModelUsageItem {
  model: string;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}

export interface SessionLogItem {
  id: number;
  source: string;
  toolName: string;
  project: string;
  sessionHash: string;
  sessionId: string | null;
  firstMessageMs: number;
  lastMessageMs: number;
  durationSeconds: number;
  activeSeconds: number;
  messageCount: number;
  userMessageCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  primaryModel: string;
  modelUsages: SessionModelUsageItem[];
  cacheHitRate: number | null;
  medianTps: number | null;
  speedIsEstimated: boolean;
  medianTtftMs: number | null;
  ttftIsEstimated: boolean;
  timedDurationMs: number;
  estimatedCostUsd: number | null;
}

export interface SessionsResponse {
  items: SessionLogItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface DimensionStatRow {
  key: string;
  label: string;
  requests: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  avgTokensPerRequest: number | null;
  sharePct: number;
  medianTps: number | null;
  speedIsEstimated: boolean;
  speedSampleCount: number;
  medianTtftMs: number | null;
  ttftIsEstimated: boolean;
  avgDurationMs: number | null;
  estimatedCostUsd: number;
  costSharePct: number;
  hasPricing: boolean;
}

export interface ToolStatusRow {
  id: string;
  name: string;
  detected: boolean;
  buckets: number;
  sessions: number;
  requests: number;
  totalTokens: number;
  cached: boolean;
  failed: boolean;
  estimatedCostUsd: number;
}

export interface SharedConfigView {
  hasApiKey: boolean;
  maskedApiKey: string | null;
  apiUrl: string;
  syncIntervalMs: number;
  configPath: string;
}

export type ThemePreference = "system" | "light" | "dark";

export interface DesktopSettings {
  uploadEnabled: boolean;
  autoStart: boolean;
  startMinimized: boolean;
  closeToTray: boolean;
  theme: ThemePreference;
  paused: boolean;
  autoRefreshIntervalMs: number;
  dismissedRebuildHintAt?: string | null;
  dismissedUpdateVersion?: string | null;
}

export interface PendingRebuildHint {
  removedBuckets: number;
  removedSessions: number;
  detectedAt: string;
}

export interface SyncState {
  status: string;
  pid?: number | null;
  lastAttemptAt?: string | null;
  lastCompletedAt?: string | null;
  lastError?: string | null;
  lastFailureAt?: string | null;
  lastResult?: {
    buckets: number;
    sessions: number;
  } | null;
  lastSource?: string | null;
  lastSuccessAt?: string | null;
  pendingRebuildHint?: PendingRebuildHint | null;
}

export interface BootstrapState {
  appVersion: string;
  sharedConfig: SharedConfigView;
  desktopSettings: DesktopSettings;
  syncState: SyncState;
  lastRefreshedAt: string | null;
  todayTokens: number | null;
  todayCostUsd?: number | null;
  syncRunning: boolean;
  scanRunning: boolean;
  updateInProgress?: boolean;
}

export type SyncProgressEvent =
  | {
      type: "stage";
      stage: "scanning" | "settings" | "uploading" | "completed" | "skipped";
      message?: string;
    }
  | {
      type: "progress";
      sentBytes: number;
      totalBytes: number;
      batch: number;
      totalBatches: number;
    };

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  hasUpdate: boolean;
  releaseUrl: string;
  publishedAt?: string | null;
  releaseNotes?: string | null;
  installerName?: string | null;
  installerUrl?: string | null;
  installerSize?: number | null;
  checksumUrl?: string | null;
  expectedSha256?: string | null;
  canAutoInstall: boolean;
  unavailableReason?: string | null;
}

export type UpdateProgressPhase =
  | "fetching_checksum"
  | "downloading"
  | "verifying"
  | "launching"
  | "error";

export interface UpdateProgressEvent {
  phase: UpdateProgressPhase;
  downloadedBytes: number;
  totalBytes?: number | null;
  percent?: number | null;
  message: string;
}

export interface PricingCatalogStatus {
  modelCount: number;
  updatedAt: string | null;
  sources: string[];
  usingBuiltinOnly: boolean;
}
