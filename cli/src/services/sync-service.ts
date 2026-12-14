import { hostname } from "node:os";
import { toProjectIdentity } from "../domain/project-identity";
import type {
  ApiSettings,
  DeviceMetadata,
  SessionMetadata,
  SessionModelUsage,
  TokenBucket,
  UploadSessionMetadata,
  UploadTokenBucket,
} from "../domain/types";
import {
  buildUploadManifestScope,
  diffUploadManifest,
  getUploadBucketContentHash,
  getUploadBucketManifestKey,
  getUploadSessionContentHash,
  getUploadSessionManifestKey,
  type UploadManifest,
  type UploadManifestScopeChange,
} from "../domain/upload-manifest";
import { ApiClient, getIngestPayloadSize } from "../infrastructure/api/client";
import { getInsecureApiUrlReason } from "../infrastructure/api/url-policy";
import {
  type Config,
  getOrCreateDeviceId,
} from "../infrastructure/config/manager";
import {
  describeExistingSyncLock,
  tryAcquireSyncLock,
} from "../infrastructure/runtime/lock";
import {
  markSyncFailed,
  markSyncStarted,
  markSyncSucceeded,
  type SyncSource,
} from "../infrastructure/runtime/state";
import {
  loadUploadManifest,
  saveUploadManifest,
} from "../infrastructure/runtime/upload-manifest";
import { logger } from "../utils/logger";
import { type AllParsersResult, runAllParsers } from "./parser-service";

const BATCH_SIZE = 100;
const SESSION_BATCH_SIZE = 500;
// Keep these in sync with web/lib/usage/contracts.ts. The server rejects
// oversized payloads or out-of-range records before ingesting the batch.
export const MAX_INGEST_PAYLOAD_BYTES = 8 * 1024 * 1024;
const INGEST_MIN_TIMESTAMP_MS = Date.UTC(2020, 0, 1);
const INGEST_FUTURE_TOLERANCE_MS = 15 * 60 * 60 * 1000;
const INGEST_MAX_SESSION_MODEL_USAGES = 100;
const INGEST_MAX_SESSION_TOKEN_COUNT = 1_000_000_000_000;
const INGEST_MAX_SESSION_TOTAL_TOKEN_COUNT = INGEST_MAX_SESSION_TOKEN_COUNT * 5;
const INGEST_MAX_TOKEN_COUNT = 200_000_000;
const INGEST_MAX_BUCKET_INPUT_TOKENS = 200_000_000;
const INGEST_MAX_BUCKET_OUTPUT_TOKENS = 20_000_000;
const INGEST_MAX_BUCKET_REASONING_TOKENS = 20_000_000;
const INGEST_MAX_BUCKET_GENERATION_TOKENS = 20_000_000;
const INGEST_MEGA_GENERATION_THRESHOLD = 10_000_000;
const INGEST_MIN_PROMPT_FOR_MEGA_GENERATION = 1_000;
/** Bounded parallelism for intermediate (non-achievement) upload batches. */
const UPLOAD_CONCURRENCY = 3;
const PROGRESS_THROTTLE_MS = 50;
const PROGRESS_BAR_WIDTH = 28;

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function renderProgressBar(progress: number): string {
  const safeProgress = Math.max(0, Math.min(progress, 1));
  const filled = Math.round(safeProgress * PROGRESS_BAR_WIDTH);
  return `${"█".repeat(filled)}${"░".repeat(PROGRESS_BAR_WIDTH - filled)}`;
}

export function shouldSyncAchievementsForBatch(
  batchIndex: number,
  totalBatches: number,
): boolean {
  return batchIndex === totalBatches - 1;
}

function writeUploadProgress(
  sent: number,
  total: number,
  batchNum: number,
  totalBatches: number,
): void {
  const pct = total > 0 ? Math.round((sent / total) * 100) : 100;
  const progressBar = renderProgressBar(total > 0 ? sent / total : 1);
  const batchLabel =
    totalBatches > 1 ? ` · batch ${batchNum}/${totalBatches}` : "";

  process.stdout.write(
    `\r  Uploading ${progressBar} ${String(pct).padStart(3, " ")}% · ${formatBytes(sent)}/${formatBytes(total)}${batchLabel}\x1b[K`,
  );
}

function formatScopeChangeReason(reason: UploadManifestScopeChange): string {
  switch (reason) {
    case "server_or_api_key":
      return "server/API key";
    case "device_id":
      return "device ID";
    case "project_identity":
      return "project identity settings";
    case "snapshot_protocol":
      return "snapshot sync protocol";
  }
}

export function resolveSnapshotResetDeviceId(input: {
  previous: UploadManifest | null;
  scopeChangedReasons: UploadManifestScopeChange[];
}): string | null {
  if (
    !input.previous ||
    input.scopeChangedReasons.includes("server_or_api_key")
  ) {
    return null;
  }
  if (input.previous.pendingResetDeviceId) {
    return input.previous.pendingResetDeviceId;
  }
  if (
    input.scopeChangedReasons.includes("project_identity") ||
    input.scopeChangedReasons.includes("snapshot_protocol")
  ) {
    return input.previous.scope.deviceId;
  }
  return null;
}

function persistUploadManifest(manifest: UploadManifest, quiet: boolean): void {
  try {
    saveUploadManifest(manifest);
  } catch (error) {
    if (!quiet) {
      logger.warn(
        `Uploaded data, but failed to update the local sync manifest: ${(error as Error).message}`,
      );
    }
  }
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

export interface SyncOptions {
  source?: SyncSource;
  throws?: boolean;
  quiet?: boolean;
  rebuild?: boolean;
  captureEntries?: boolean;
  onParsed?: (parsed: AllParsersResult) => void;
  onEvent?: (event: SyncProgressEvent) => void;
}

export interface SyncResult {
  buckets: number;
  sessions: number;
  skipped?: "locked";
}

const EXPIRED_CURSOR_AUTH_PATTERN =
  /\b(?:401|403)\b|login expired|auth failed/i;

function manifestHasSource(manifest: UploadManifest, source: string): boolean {
  for (const key of Object.keys(manifest.buckets)) {
    if (key.split("|")[1] === source) return true;
  }
  for (const key of Object.keys(manifest.sessions)) {
    if (key.split("|")[1] === source) return true;
  }
  return false;
}

function isExpiredCursorAuthOnly(
  source: string,
  reason: string | undefined,
  manifest: UploadManifest | null,
): boolean {
  return (
    source === "cursor" &&
    Boolean(reason && EXPIRED_CURSOR_AUTH_PATTERN.test(reason)) &&
    manifest !== null &&
    !manifestHasSource(manifest, "cursor")
  );
}

function formatFailedSourceDetails(
  failedSources: string[],
  failedSourceReasons?: Record<string, string>,
): string {
  if (!failedSourceReasons) return "";
  const entries = failedSources
    .map((src) =>
      failedSourceReasons[src] ? `${src}: ${failedSourceReasons[src]}` : null,
    )
    .filter((entry): entry is string => entry !== null);
  return entries.length > 0 ? ` Details: ${entries.join("; ")}.` : "";
}

function stripNul(value: string): string {
  return value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
}

function toDeviceMetadata(config: Config): DeviceMetadata {
  const rawHost = stripNul(hostname().replace(/\.local$/, "")).trim();
  return {
    deviceId: getOrCreateDeviceId(config),
    hostname: rawHost || "unknown",
  };
}

function capSessionModelUsages(
  usages: SessionModelUsage[],
): SessionModelUsage[] {
  const cleaned = usages.map((usage) => ({
    ...usage,
    model: stripNul(usage.model),
    cacheCreationTokens: usage.cacheCreationTokens ?? 0,
  }));

  if (cleaned.length <= INGEST_MAX_SESSION_MODEL_USAGES) {
    return cleaned;
  }

  const head = cleaned.slice(0, INGEST_MAX_SESSION_MODEL_USAGES - 1);
  const overflow = cleaned.slice(INGEST_MAX_SESSION_MODEL_USAGES - 1);
  const existingOther = head.find((item) => item.model === "other");
  const target: SessionModelUsage = existingOther ?? {
    model: "other",
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
    totalTokens: 0,
  };

  for (const item of overflow) {
    target.inputTokens += item.inputTokens;
    target.outputTokens += item.outputTokens;
    target.reasoningTokens += item.reasoningTokens;
    target.cachedTokens += item.cachedTokens;
    target.cacheCreationTokens =
      (target.cacheCreationTokens ?? 0) + (item.cacheCreationTokens ?? 0);
    target.totalTokens += item.totalTokens;
  }

  return existingOther ? head : [...head, target];
}

function isValidSessionTokenCount(
  value: number | undefined,
  max: number,
  allowUndefined = false,
): boolean {
  if (value === undefined) {
    return allowUndefined;
  }
  return Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function exceedsSessionTokenBounds(session: UploadSessionMetadata): boolean {
  if (
    !isValidSessionTokenCount(
      session.inputTokens,
      INGEST_MAX_SESSION_TOKEN_COUNT,
      true,
    ) ||
    !isValidSessionTokenCount(
      session.outputTokens,
      INGEST_MAX_SESSION_TOKEN_COUNT,
      true,
    ) ||
    !isValidSessionTokenCount(
      session.reasoningTokens,
      INGEST_MAX_SESSION_TOKEN_COUNT,
      true,
    ) ||
    !isValidSessionTokenCount(
      session.cachedTokens,
      INGEST_MAX_SESSION_TOKEN_COUNT,
      true,
    ) ||
    !isValidSessionTokenCount(
      session.cacheCreationTokens,
      INGEST_MAX_SESSION_TOKEN_COUNT,
      true,
    ) ||
    !isValidSessionTokenCount(
      session.totalTokens,
      INGEST_MAX_SESSION_TOTAL_TOKEN_COUNT,
      true,
    )
  ) {
    return true;
  }

  let inputTotal = 0;
  let outputTotal = 0;
  let reasoningTotal = 0;
  let cachedTotal = 0;
  let cacheCreationTotal = 0;

  for (const usage of session.modelUsages ?? []) {
    const usageCacheCreation = usage.cacheCreationTokens ?? 0;
    if (
      !isValidSessionTokenCount(
        usage.inputTokens,
        INGEST_MAX_SESSION_TOKEN_COUNT,
      ) ||
      !isValidSessionTokenCount(
        usage.outputTokens,
        INGEST_MAX_SESSION_TOKEN_COUNT,
      ) ||
      !isValidSessionTokenCount(
        usage.reasoningTokens,
        INGEST_MAX_SESSION_TOKEN_COUNT,
      ) ||
      !isValidSessionTokenCount(
        usage.cachedTokens,
        INGEST_MAX_SESSION_TOKEN_COUNT,
      ) ||
      !isValidSessionTokenCount(
        usageCacheCreation,
        INGEST_MAX_SESSION_TOKEN_COUNT,
      ) ||
      !isValidSessionTokenCount(
        usage.totalTokens,
        INGEST_MAX_SESSION_TOTAL_TOKEN_COUNT,
      )
    ) {
      return true;
    }

    inputTotal += usage.inputTokens;
    outputTotal += usage.outputTokens;
    reasoningTotal += usage.reasoningTokens;
    cachedTotal += usage.cachedTokens;
    cacheCreationTotal += usageCacheCreation;
  }

  return (
    inputTotal > INGEST_MAX_SESSION_TOKEN_COUNT ||
    outputTotal > INGEST_MAX_SESSION_TOKEN_COUNT ||
    reasoningTotal > INGEST_MAX_SESSION_TOKEN_COUNT ||
    cachedTotal > INGEST_MAX_SESSION_TOKEN_COUNT ||
    cacheCreationTotal > INGEST_MAX_SESSION_TOKEN_COUNT
  );
}

function isIngestTimestampValid(iso: string, maxMs: number): boolean {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms >= INGEST_MIN_TIMESTAMP_MS && ms <= maxMs;
}

export function filterValidUploadRecords(
  buckets: UploadTokenBucket[],
  sessions: UploadSessionMetadata[],
  nowMs = Date.now(),
): {
  buckets: UploadTokenBucket[];
  sessions: UploadSessionMetadata[];
  skippedBuckets: number;
  skippedSessions: number;
} {
  const maxMs = nowMs + INGEST_FUTURE_TOLERANCE_MS;
  const validBuckets: UploadTokenBucket[] = [];
  let skippedBuckets = 0;

  for (const bucket of buckets) {
    const cacheCreation = bucket.cacheCreationTokens ?? 0;
    const generationTokens = bucket.outputTokens + bucket.reasoningTokens;
    const promptSideTokens =
      bucket.inputTokens + bucket.cachedTokens + cacheCreation;
    const exceedsPhysicalBounds =
      bucket.inputTokens > INGEST_MAX_BUCKET_INPUT_TOKENS ||
      bucket.outputTokens > INGEST_MAX_BUCKET_OUTPUT_TOKENS ||
      bucket.reasoningTokens > INGEST_MAX_BUCKET_REASONING_TOKENS ||
      bucket.cachedTokens > INGEST_MAX_TOKEN_COUNT ||
      cacheCreation > INGEST_MAX_TOKEN_COUNT ||
      generationTokens > INGEST_MAX_BUCKET_GENERATION_TOKENS ||
      (generationTokens > INGEST_MEGA_GENERATION_THRESHOLD &&
        promptSideTokens < INGEST_MIN_PROMPT_FOR_MEGA_GENERATION);

    if (
      bucket.source.trim().length === 0 ||
      !isIngestTimestampValid(bucket.bucketStart, maxMs) ||
      exceedsPhysicalBounds
    ) {
      skippedBuckets++;
      continue;
    }
    validBuckets.push(bucket);
  }

  const validSessions: UploadSessionMetadata[] = [];
  let skippedSessions = 0;

  for (const session of sessions) {
    const firstMs = Date.parse(session.firstMessageAt);
    const lastMs = Date.parse(session.lastMessageAt);
    if (
      session.source.trim().length === 0 ||
      session.sessionHash.trim().length === 0 ||
      !Number.isFinite(firstMs) ||
      !Number.isFinite(lastMs) ||
      firstMs < INGEST_MIN_TIMESTAMP_MS ||
      firstMs > maxMs ||
      lastMs < INGEST_MIN_TIMESTAMP_MS ||
      lastMs > maxMs ||
      firstMs > lastMs ||
      exceedsSessionTokenBounds(session)
    ) {
      skippedSessions++;
      continue;
    }
    validSessions.push(
      session.userMessageCount > session.messageCount
        ? { ...session, userMessageCount: session.messageCount }
        : session,
    );
  }

  return {
    buckets: validBuckets,
    sessions: validSessions,
    skippedBuckets,
    skippedSessions,
  };
}

function createProjectIdentityResolver(settings: ApiSettings) {
  const identities = new Map<string, ReturnType<typeof toProjectIdentity>>();

  return (project: string) => {
    const name = stripNul(project) || "unknown";
    let identity = identities.get(name);
    if (!identity) {
      identity = toProjectIdentity({
        project: name,
        mode: settings.projectMode,
        salt: settings.projectHashSalt,
      });
      identities.set(name, identity);
    }
    return identity;
  };
}

type ProjectIdentityResolver = ReturnType<typeof createProjectIdentityResolver>;

export function toUploadBuckets(
  buckets: TokenBucket[],
  settings: ApiSettings,
  device: DeviceMetadata,
  resolveProject: ProjectIdentityResolver = createProjectIdentityResolver(
    settings,
  ),
): UploadTokenBucket[] {
  const aggregated = new Map<string, UploadTokenBucket>();
  const safeHostname = stripNul(device.hostname).trim() || "unknown";

  for (const bucket of buckets) {
    const source = stripNul(bucket.source);
    const model = stripNul(bucket.model);
    const project = resolveProject(bucket.project);
    const projectKey = stripNul(project.projectKey);
    const projectLabel = stripNul(project.projectLabel);
    const key = [
      source,
      model,
      projectKey,
      bucket.bucketStart,
      device.deviceId,
    ].join("|");

    const existing = aggregated.get(key);
    if (existing) {
      existing.inputTokens += bucket.inputTokens;
      existing.outputTokens += bucket.outputTokens;
      existing.reasoningTokens += bucket.reasoningTokens || 0;
      existing.cachedTokens += bucket.cachedTokens || 0;
      existing.cacheCreationTokens =
        (existing.cacheCreationTokens ?? 0) + (bucket.cacheCreationTokens ?? 0);
      existing.totalTokens += bucket.totalTokens;
      continue;
    }

    aggregated.set(key, {
      source,
      model,
      projectKey,
      projectLabel,
      bucketStart: bucket.bucketStart,
      deviceId: device.deviceId,
      hostname: safeHostname,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      reasoningTokens: bucket.reasoningTokens || 0,
      cachedTokens: bucket.cachedTokens || 0,
      cacheCreationTokens: bucket.cacheCreationTokens ?? 0,
      totalTokens: bucket.totalTokens,
    });
  }

  return Array.from(aggregated.values());
}

export function toUploadSessions(
  sessions: SessionMetadata[],
  settings: ApiSettings,
  device: DeviceMetadata,
  resolveProject: ProjectIdentityResolver = createProjectIdentityResolver(
    settings,
  ),
): UploadSessionMetadata[] {
  const safeHostname = stripNul(device.hostname).trim() || "unknown";

  return sessions.map((session) => {
    const project = resolveProject(session.project);

    return {
      source: stripNul(session.source),
      projectKey: stripNul(project.projectKey),
      projectLabel: stripNul(project.projectLabel),
      sessionHash: stripNul(session.sessionHash),
      deviceId: device.deviceId,
      hostname: safeHostname,
      firstMessageAt: session.firstMessageAt,
      lastMessageAt: session.lastMessageAt,
      durationSeconds: session.durationSeconds,
      activeSeconds: session.activeSeconds,
      messageCount: session.messageCount,
      userMessageCount: session.userMessageCount,
      inputTokens: session.inputTokens,
      outputTokens: session.outputTokens,
      reasoningTokens: session.reasoningTokens,
      cachedTokens: session.cachedTokens,
      cacheCreationTokens: session.cacheCreationTokens ?? 0,
      totalTokens: session.totalTokens,
      primaryModel: stripNul(session.primaryModel),
      modelUsages: capSessionModelUsages(session.modelUsages ?? []),
    };
  });
}

class SyncFailure extends Error {
  constructor(
    message: string,
    readonly kind: "auth_error" | "error",
    causeError?: Error,
  ) {
    super(message, causeError ? { cause: causeError } : undefined);
    this.name = "SyncFailure";
  }
}

export type UploadBatch = {
  buckets: UploadTokenBucket[];
  sessions: UploadSessionMetadata[];
};

type PlannedUploadBatch = UploadBatch & {
  /** Serialized byte size with `syncAchievements: false` (upper bound). */
  sizeBytes: number;
};

function splitOversizedUploadBatch(
  device: DeviceMetadata,
  buckets: UploadTokenBucket[],
  sessions: UploadSessionMetadata[],
): PlannedUploadBatch[] {
  // Measure with `syncAchievements: false` (1 byte larger than `true`), so a
  // single measurement validates the payload cap and gives exact batch sizes.
  const payloadSize = getIngestPayloadSize(device, buckets, sessions, {
    syncAchievements: false,
  });

  if (payloadSize <= MAX_INGEST_PAYLOAD_BYTES) {
    return [{ buckets, sessions, sizeBytes: payloadSize }];
  }

  if (buckets.length + sessions.length <= 1) {
    throw new SyncFailure(
      `A single usage record exceeds the ${formatBytes(MAX_INGEST_PAYLOAD_BYTES)} ingest payload limit. Reduce the record size before syncing.`,
      "error",
    );
  }

  // Split the larger dimension first. This keeps bucket-only and
  // session-only uploads balanced while preserving source order.
  if (sessions.length > 1 && sessions.length >= buckets.length) {
    const midpoint = Math.ceil(sessions.length / 2);
    return [
      ...splitOversizedUploadBatch(
        device,
        buckets,
        sessions.slice(0, midpoint),
      ),
      ...splitOversizedUploadBatch(device, [], sessions.slice(midpoint)),
    ];
  }

  if (buckets.length > 1) {
    const midpoint = Math.ceil(buckets.length / 2);
    return [
      ...splitOversizedUploadBatch(
        device,
        buckets.slice(0, midpoint),
        sessions,
      ),
      ...splitOversizedUploadBatch(device, buckets.slice(midpoint), []),
    ];
  }

  return [
    ...splitOversizedUploadBatch(device, buckets, []),
    ...splitOversizedUploadBatch(device, [], sessions),
  ];
}

function planUploadBatches(
  device: DeviceMetadata,
  buckets: UploadTokenBucket[],
  sessions: UploadSessionMetadata[],
): PlannedUploadBatch[] {
  const batches: PlannedUploadBatch[] = [];
  let bucketOffset = 0;
  let sessionOffset = 0;

  while (bucketOffset < buckets.length || sessionOffset < sessions.length) {
    const batchBuckets = buckets.slice(bucketOffset, bucketOffset + BATCH_SIZE);
    const batchSessions = sessions.slice(
      sessionOffset,
      sessionOffset + SESSION_BATCH_SIZE,
    );

    batches.push(
      ...splitOversizedUploadBatch(device, batchBuckets, batchSessions),
    );
    bucketOffset += batchBuckets.length;
    sessionOffset += batchSessions.length;
  }

  return batches;
}

export function buildUploadBatches(
  device: DeviceMetadata,
  buckets: UploadTokenBucket[],
  sessions: UploadSessionMetadata[],
): UploadBatch[] {
  return planUploadBatches(device, buckets, sessions).map(
    ({ buckets: batchBuckets, sessions: batchSessions }) => ({
      buckets: batchBuckets,
      sessions: batchSessions,
    }),
  );
}

export async function runSync(
  config: Config,
  opts: SyncOptions = {},
): Promise<SyncResult> {
  const {
    quiet = false,
    source = "manual",
    throws = false,
    rebuild = false,
    captureEntries = false,
    onParsed,
    onEvent,
  } = opts;
  const emitEvent = (event: SyncProgressEvent) => {
    try {
      onEvent?.(event);
    } catch {
      // Never let a listener error abort sync state transitions.
    }
  };

  const lock = tryAcquireSyncLock(source);
  if (!lock) {
    const detail = describeExistingSyncLock();
    const message = detail
      ? `Another sync is already running (${detail}). Skipping.`
      : "Another sync is already running. Skipping.";

    logger.info(message);
    emitEvent({ type: "stage", stage: "skipped", message });
    return {
      buckets: 0,
      sessions: 0,
      skipped: "locked",
    };
  }

  markSyncStarted(source);
  emitEvent({ type: "stage", stage: "scanning" });

  let totalIngested = 0;
  let totalSessionsSynced = 0;
  let caughtError: SyncFailure | null = null;
  let snapshotResetAttempted = false;
  let settingsAbortController: AbortController | null = null;

  try {
    const apiUrl = config.apiUrl || "https://token.yishiguji.com";
    const insecureUrlReason = getInsecureApiUrlReason(apiUrl);
    const apiClient = new ApiClient(apiUrl, config.apiKey);

    type SettingsFetchResult =
      | { ok: true; value: ApiSettings | null }
      | { ok: false; error: unknown };

    // Overlap the settings RTT with local parser scans on normal syncs.
    // Rebuilds wait for parsers first so a failed scan never touches the API.
    let prefetchedSettings: Promise<SettingsFetchResult> | null = null;
    if (!rebuild && !insecureUrlReason) {
      settingsAbortController = new AbortController();
      prefetchedSettings = apiClient
        .fetchSettings(settingsAbortController.signal)
        .then(
          (value): SettingsFetchResult => ({ ok: true, value }),
          (error): SettingsFetchResult => ({ ok: false, error }),
        );
    }

    const parsed = await runAllParsers(
      captureEntries ? { captureEntries: true } : undefined,
    );
    if (onParsed) {
      try {
        onParsed(parsed);
      } catch {
        // Never let a listener error abort sync state transitions.
      }
    }
    const {
      buckets: allBuckets,
      sessions: allSessions,
      parserResults,
      failedSources = [],
      failedSourceReasons,
    } = parsed;

    const previousManifestForRebuild = rebuild ? loadUploadManifest() : null;
    const blockingRebuildSources = rebuild
      ? failedSources.filter((src) => {
          if (
            isExpiredCursorAuthOnly(
              src,
              failedSourceReasons?.[src],
              previousManifestForRebuild,
            )
          ) {
            if (!quiet) {
              logger.warn(
                "Skipping expired cursor auth during rebuild (no prior Cursor history in local manifest).",
              );
            }
            return false;
          }
          return true;
        })
      : failedSources;

    if (rebuild && blockingRebuildSources.length > 0) {
      const details = formatFailedSourceDetails(
        blockingRebuildSources,
        failedSourceReasons,
      );
      throw new SyncFailure(
        `Cannot rebuild: incomplete or failed parsers (${blockingRebuildSources.join(", ")}).${details} Remote history has not been changed.`,
        "error",
      );
    }

    if (allBuckets.length === 0 && allSessions.length === 0) {
      if (rebuild) {
        throw new SyncFailure(
          "Cannot rebuild from an empty scan. Restore complete local logs first. Remote history has not been changed.",
          "error",
        );
      }
      if (failedSources.length > 0) {
        throw new SyncFailure(
          `Sync failed: no usage data collected and parsers failed (${failedSources.join(", ")}).`,
          "error",
        );
      }
      if (!quiet) {
        logger.info("No new usage data found.");
      }
      markSyncSucceeded(source, { buckets: 0, sessions: 0 });
      emitEvent({
        type: "stage",
        stage: "completed",
        message: "No new usage data found.",
      });
      return { buckets: 0, sessions: 0 };
    }

    if (!quiet && parserResults.length > 0) {
      for (const p of parserResults) {
        const parts: string[] = [];
        if (p.buckets > 0) parts.push(`${p.buckets} buckets`);
        if (p.sessions > 0) parts.push(`${p.sessions} sessions`);
        // 标出复用的工具，否则一次很快的同步看不出是跳过了重扫还是没数据。
        const suffix = p.cached ? " (unchanged)" : "";
        logger.info(`  ${p.source}: ${parts.join(", ")}${suffix}`);
      }
    }

    if (insecureUrlReason) {
      throw new SyncFailure(insecureUrlReason, "error");
    }

    emitEvent({ type: "stage", stage: "settings" });
    let settings: ApiSettings | null;
    try {
      if (prefetchedSettings) {
        const settled = await prefetchedSettings;
        if (!settled.ok) {
          throw settled.error;
        }
        settings = settled.value;
      } else {
        settings = await apiClient.fetchSettings();
      }
    } catch (error) {
      if ((error as Error).message === "UNAUTHORIZED") {
        throw new SyncFailure(
          "Invalid API key. Run `tokenarena init` to reconfigure.",
          "auth_error",
          error as Error,
        );
      }

      throw new SyncFailure(
        `Could not fetch usage settings: ${(error as Error).message}`,
        "error",
        error as Error,
      );
    }

    if (!settings) {
      throw new SyncFailure(
        "Could not fetch usage settings. Check your server URL and API key.",
        "error",
      );
    }

    const device = toDeviceMetadata(config);
    const manifestScope = buildUploadManifestScope({
      apiKey: config.apiKey,
      apiUrl,
      deviceId: device.deviceId,
      settings,
    });
    const resolveProject = createProjectIdentityResolver(settings);
    const rawUploadBuckets = toUploadBuckets(
      allBuckets,
      settings,
      device,
      resolveProject,
    );
    const rawUploadSessions = toUploadSessions(
      allSessions,
      settings,
      device,
      resolveProject,
    );
    const validated = filterValidUploadRecords(
      rawUploadBuckets,
      rawUploadSessions,
    );
    if (validated.skippedBuckets > 0 || validated.skippedSessions > 0) {
      const skippedParts: string[] = [];
      if (validated.skippedBuckets > 0) {
        skippedParts.push(`${validated.skippedBuckets} buckets`);
      }
      if (validated.skippedSessions > 0) {
        skippedParts.push(`${validated.skippedSessions} sessions`);
      }
      logger.warn(
        `Skipped ${skippedParts.join(" + ")} with invalid or out-of-range timestamps before uploading.`,
      );
    }
    const uploadBuckets = validated.buckets;
    const uploadSessions = validated.sessions;

    if (uploadBuckets.length === 0 && uploadSessions.length === 0) {
      if (rebuild) {
        throw new SyncFailure(
          "Cannot rebuild: no valid usage records remain after validation. Remote history has not been changed.",
          "error",
        );
      }
      if (failedSources.length > 0) {
        throw new SyncFailure(
          `Sync failed: no valid usage data remained and parsers failed (${failedSources.join(", ")}).`,
          "error",
        );
      }
      if (!quiet) {
        logger.info("No valid usage data to upload.");
      }
      markSyncSucceeded(source, { buckets: 0, sessions: 0 });
      emitEvent({
        type: "stage",
        stage: "completed",
        message: "No valid usage data to upload.",
      });
      return { buckets: 0, sessions: 0 };
    }

    const previousManifest = loadUploadManifest();
    const uploadDiff = diffUploadManifest({
      buckets: uploadBuckets,
      failedSources,
      previous: previousManifest,
      scope: manifestScope,
      sessions: uploadSessions,
    });
    const snapshotResetDeviceId = rebuild
      ? device.deviceId
      : resolveSnapshotResetDeviceId({
          previous: previousManifest,
          scopeChangedReasons: uploadDiff.scopeChangedReasons,
        });
    const blockingResetSources = failedSources.filter(
      (src) =>
        !isExpiredCursorAuthOnly(
          src,
          failedSourceReasons?.[src],
          previousManifest,
        ),
    );
    if (snapshotResetDeviceId && blockingResetSources.length > 0) {
      const details = formatFailedSourceDetails(
        blockingResetSources,
        failedSourceReasons,
      );
      throw new SyncFailure(
        `Cannot replace the device snapshot: incomplete or failed parsers (${blockingResetSources.join(", ")}).${details} Remote history has not been changed.`,
        "error",
      );
    }
    const changedBuckets = snapshotResetDeviceId
      ? uploadBuckets
      : uploadDiff.bucketsToUpload;
    const changedSessions = snapshotResetDeviceId
      ? uploadSessions
      : uploadDiff.sessionsToUpload;

    if (!rebuild && !quiet && uploadDiff.scopeChangedReasons.length > 0) {
      const scopeReasons = uploadDiff.scopeChangedReasons
        .map(formatScopeChangeReason)
        .join(", ");
      logger.warn(
        snapshotResetDeviceId
          ? `Upload scope changed (${scopeReasons}). The previous device snapshot will be replaced to apply the new privacy or protocol settings.`
          : `Upload scope changed (${scopeReasons}). Current records will be uploaded again; remote records from the previous server, account or device are preserved.`,
      );
    }

    if (
      !rebuild &&
      !quiet &&
      (uploadDiff.removedBuckets > 0 || uploadDiff.removedSessions > 0)
    ) {
      const parts: string[] = [];
      if (uploadDiff.removedBuckets > 0) {
        parts.push(`${uploadDiff.removedBuckets} buckets`);
      }
      if (uploadDiff.removedSessions > 0) {
        parts.push(`${uploadDiff.removedSessions} sessions`);
      }
      logger.warn(
        `Detected ${parts.join(" + ")} that were present in the previous local snapshot but are missing now. Remote history is preserved. Use tokenarena sync --rebuild to replace it only when complete local logs are available.`,
      );
    }

    if (changedBuckets.length === 0 && changedSessions.length === 0) {
      if (!quiet) {
        const skippedParts: string[] = [];
        if (uploadDiff.unchangedBuckets > 0) {
          skippedParts.push(`${uploadDiff.unchangedBuckets} unchanged buckets`);
        }
        if (uploadDiff.unchangedSessions > 0) {
          skippedParts.push(
            `${uploadDiff.unchangedSessions} unchanged sessions`,
          );
        }
        logger.info(
          skippedParts.length > 0
            ? `No new or updated usage data to upload. Skipped ${skippedParts.join(" + ")}.`
            : "No new or updated usage data to upload.",
        );
      }
      // 首次同步、rebuild 和 scope 变化都会上传全部记录，走不到这里；此时新清单
      // 与旧清单只差 updatedAt，只有旧记录消失时才需要落盘。
      if (uploadDiff.removedBuckets > 0 || uploadDiff.removedSessions > 0) {
        persistUploadManifest(uploadDiff.nextManifest, quiet);
        markSyncSucceeded(
          source,
          { buckets: 0, sessions: 0 },
          {
            removedBuckets: uploadDiff.removedBuckets,
            removedSessions: uploadDiff.removedSessions,
          },
        );
      } else {
        markSyncSucceeded(source, { buckets: 0, sessions: 0 });
      }
      emitEvent({
        type: "stage",
        stage: "completed",
        message: "No new or updated usage data to upload.",
      });
      return { buckets: 0, sessions: 0 };
    }

    const uploadBatches = planUploadBatches(
      device,
      changedBuckets,
      changedSessions,
    );
    const totalBatches = uploadBatches.length;
    // `sizeBytes` was measured with `syncAchievements: false`; the final batch
    // uses `true`, which is 1 byte shorter ("true" vs "false").
    const batchPayloadSizes = uploadBatches.map((batch, batchIdx) =>
      shouldSyncAchievementsForBatch(batchIdx, totalBatches)
        ? Math.max(0, batch.sizeBytes - 1)
        : batch.sizeBytes,
    );
    const totalPayloadBytes = batchPayloadSizes.reduce(
      (sum, size) => sum + size,
      0,
    );
    if (snapshotResetDeviceId) {
      // 清空本地指纹并记录待删除设备必须先落盘；删除或上传中断后，普通 sync 才会重试删除或补传。
      // 此处不能使用会吞掉写盘错误的 persistUploadManifest。
      saveUploadManifest({
        ...uploadDiff.nextManifest,
        // 自动隐私迁移保留旧 scope；清理中断后，下次同步仍会重试删除旧快照。
        scope:
          !rebuild && previousManifest ? previousManifest.scope : manifestScope,
        buckets: {},
        sessions: {},
        pendingResetDeviceId: snapshotResetDeviceId,
      });
      snapshotResetAttempted = true;
      const deleted = await apiClient.deleteDeviceData(snapshotResetDeviceId);
      // Clear pendingResetDeviceId right after remote deletion succeeds so an
      // interrupted upload resumes without deleting newly uploaded batches.
      persistUploadManifest(
        {
          ...uploadDiff.nextManifest,
          scope: manifestScope,
          buckets: {},
          sessions: {},
        },
        quiet,
      );
      if (!quiet) {
        logger.info(
          `Replacing the device snapshot (${deleted.deletedBuckets} buckets and ${deleted.deletedSessions} sessions cleared).`,
        );
      }
    }

    const checkpointManifest: UploadManifest =
      snapshotResetDeviceId ||
      !previousManifest ||
      uploadDiff.scopeChangedReasons.length > 0
        ? {
            version: uploadDiff.nextManifest.version,
            scope: manifestScope,
            buckets: {},
            sessions: {},
            updatedAt: uploadDiff.nextManifest.updatedAt,
          }
        : {
            version: uploadDiff.nextManifest.version,
            scope: manifestScope,
            buckets: { ...previousManifest.buckets },
            sessions: { ...previousManifest.sessions },
            updatedAt: uploadDiff.nextManifest.updatedAt,
          };

    if (!quiet) {
      const parts: string[] = [];
      if (changedBuckets.length > 0) {
        parts.push(`${changedBuckets.length} buckets`);
      }
      if (changedSessions.length > 0) {
        parts.push(`${changedSessions.length} sessions`);
      }
      const skippedParts: string[] = [];
      if (!snapshotResetDeviceId && uploadDiff.unchangedBuckets > 0) {
        skippedParts.push(`${uploadDiff.unchangedBuckets} unchanged buckets`);
      }
      if (!snapshotResetDeviceId && uploadDiff.unchangedSessions > 0) {
        skippedParts.push(`${uploadDiff.unchangedSessions} unchanged sessions`);
      }
      logger.info(
        `Uploading ${parts.join(" + ")} (${totalBatches} batch${totalBatches > 1 ? "es" : ""}${skippedParts.length > 0 ? `, skipped ${skippedParts.join(" + ")}` : ""})...`,
      );
    }

    const batchSentBytes = new Array<number>(totalBatches).fill(0);
    let completedBatches = 0;
    let lastProgressWriteAt = 0;
    emitEvent({ type: "stage", stage: "uploading" });

    const uploadSingleBatch = async (batchIdx: number) => {
      const uploadBatch = uploadBatches[batchIdx];
      if (!uploadBatch) {
        throw new SyncFailure("Upload batch planning failed.", "error");
      }
      const { buckets: batch, sessions: batchSessions } = uploadBatch;
      const result = await apiClient.ingest(
        device,
        batch,
        batchSessions.length > 0 ? batchSessions : undefined,
        quiet && !onEvent
          ? undefined
          : (sent, total) => reportProgress(batchIdx, sent, total),
        {
          syncAchievements: shouldSyncAchievementsForBatch(
            batchIdx,
            totalBatches,
          ),
        },
      );

      totalIngested += result.ingested ?? batch.length;
      totalSessionsSynced += result.sessions ?? batchSessions.length;
      batchSentBytes[batchIdx] = batchPayloadSizes[batchIdx] ?? 0;
      completedBatches += 1;

      for (const item of batch) {
        checkpointManifest.buckets[getUploadBucketManifestKey(item)] =
          getUploadBucketContentHash(item);
      }
      for (const item of batchSessions) {
        checkpointManifest.sessions[getUploadSessionManifestKey(item)] =
          getUploadSessionContentHash(item);
      }
      if (totalBatches > 1 && batchIdx < totalBatches - 1) {
        checkpointManifest.updatedAt = new Date().toISOString();
        persistUploadManifest(checkpointManifest, quiet);
      }

      emitEvent({
        type: "progress",
        sentBytes: Math.min(
          batchSentBytes.reduce((sum, n) => sum + n, 0),
          totalPayloadBytes,
        ),
        totalBytes: totalPayloadBytes,
        batch: completedBatches,
        totalBatches,
      });
    };

    const reportProgress = (
      batchIdx: number,
      sent: number,
      batchTotal: number,
    ) => {
      batchSentBytes[batchIdx] = sent;
      const now = Date.now();
      if (
        sent < batchTotal &&
        now - lastProgressWriteAt < PROGRESS_THROTTLE_MS
      ) {
        return;
      }
      lastProgressWriteAt = now;
      const displayTotal = totalPayloadBytes || batchTotal;
      const totalSent = Math.min(
        batchSentBytes.reduce((sum, n) => sum + n, 0),
        displayTotal,
      );
      const displayBatch = Math.min(totalBatches, completedBatches + 1);
      emitEvent({
        type: "progress",
        sentBytes: totalSent,
        totalBytes: displayTotal,
        batch: displayBatch,
        totalBatches,
      });
      if (!quiet) {
        writeUploadProgress(
          totalSent,
          displayTotal,
          displayBatch,
          totalBatches,
        );
      }
    };

    // Upload intermediate batches (syncAchievements: false) with bounded
    // concurrency, then upload the final batch after they all succeed so
    // achievement synchronization sees the complete snapshot.
    const intermediateCount = Math.max(0, totalBatches - 1);
    if (intermediateCount > 0) {
      let nextIdx = 0;
      let firstError: unknown = null;
      let failed = false;

      const worker = async () => {
        while (!failed) {
          const batchIdx = nextIdx++;
          if (batchIdx >= intermediateCount) break;
          try {
            await uploadSingleBatch(batchIdx);
          } catch (error) {
            const isAuthError =
              error instanceof Error && error.message === "UNAUTHORIZED";
            if (!failed || isAuthError) {
              failed = true;
              firstError = error;
            }
            break;
          }
        }
      };

      const workerCount = Math.min(UPLOAD_CONCURRENCY, intermediateCount);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (failed) {
        throw firstError;
      }
    }

    if (totalBatches > 0) {
      await uploadSingleBatch(totalBatches - 1);
    }

    if (
      !quiet &&
      (totalBatches > 1 ||
        changedBuckets.length > 0 ||
        changedSessions.length > 0)
    ) {
      writeUploadProgress(
        totalPayloadBytes,
        totalPayloadBytes,
        totalBatches,
        totalBatches,
      );
      process.stdout.write("\n");
    }

    const syncParts = [`${totalIngested} buckets`];
    if (totalSessionsSynced > 0) {
      syncParts.push(`${totalSessionsSynced} sessions`);
    }
    logger.info(`Synced ${syncParts.join(" + ")}.`);

    if (!quiet) {
      logger.info(`\nView your dashboard at: ${apiUrl}/usage`);
    }

    persistUploadManifest(uploadDiff.nextManifest, quiet);
    if (snapshotResetDeviceId) {
      markSyncSucceeded(
        source,
        {
          buckets: totalIngested,
          sessions: totalSessionsSynced,
        },
        { rebuild: true },
      );
    } else if (
      uploadDiff.removedBuckets > 0 ||
      uploadDiff.removedSessions > 0
    ) {
      markSyncSucceeded(
        source,
        {
          buckets: totalIngested,
          sessions: totalSessionsSynced,
        },
        {
          removedBuckets: uploadDiff.removedBuckets,
          removedSessions: uploadDiff.removedSessions,
        },
      );
    } else {
      markSyncSucceeded(source, {
        buckets: totalIngested,
        sessions: totalSessionsSynced,
      });
    }
    emitEvent({
      type: "stage",
      stage: "completed",
      message: `Synced ${syncParts.join(" + ")}.`,
    });

    return {
      buckets: totalIngested,
      sessions: totalSessionsSynced,
    };
  } catch (error) {
    const httpErr = error as Error & { statusCode?: number };

    if (httpErr.message === "UNAUTHORIZED") {
      caughtError = new SyncFailure(
        "Invalid API key. Run `tokenarena init` to reconfigure.",
        "auth_error",
        error as Error,
      );
    } else if (error instanceof SyncFailure) {
      caughtError = error;
    } else if (totalIngested > 0 || totalSessionsSynced > 0) {
      caughtError = new SyncFailure(
        `Sync partially completed (${totalIngested} buckets and ${totalSessionsSynced} sessions uploaded). ${httpErr.message}`,
        "error",
        error as Error,
      );
    } else {
      caughtError = new SyncFailure(
        `Sync failed: ${httpErr.message}`,
        "error",
        error as Error,
      );
    }

    if (snapshotResetAttempted) {
      caughtError = new SyncFailure(
        (rebuild ? "Rebuild" : "Snapshot replacement") +
          " did not finish. Run tokenarena sync to retry. " +
          caughtError.message,
        caughtError.kind,
        caughtError.cause instanceof Error ? caughtError.cause : undefined,
      );
    }
    markSyncFailed(source, caughtError.message, caughtError.kind);
  } finally {
    settingsAbortController?.abort();
    lock.release();
  }

  if (!caughtError) {
    return {
      buckets: totalIngested,
      sessions: totalSessionsSynced,
    };
  }

  logger.error(caughtError.message);
  if (throws) {
    throw caughtError;
  }
  process.exit(1);
}
