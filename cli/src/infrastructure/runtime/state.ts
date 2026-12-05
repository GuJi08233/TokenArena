import { existsSync, readFileSync } from "node:fs";
import { writePrivateFile } from "../fs/private-files";
import { ensureAppDirs, getSyncStatePath } from "./paths";

export type SyncSource = "daemon" | "default" | "desktop" | "init" | "manual";

export type SyncStateStatus =
  | "auth_error"
  | "error"
  | "idle"
  | "skipped_locked"
  | "syncing";

export interface PendingRebuildHint {
  removedBuckets: number;
  removedSessions: number;
  detectedAt: string;
}

export interface SyncState {
  pid?: number;
  lastAttemptAt?: string;
  lastCompletedAt?: string;
  lastError?: string;
  lastFailureAt?: string;
  lastResult?: {
    buckets: number;
    sessions: number;
  };
  lastSource?: SyncSource;
  lastSuccessAt?: string;
  pendingRebuildHint?: PendingRebuildHint;
  status: SyncStateStatus;
}

function getDefaultState(): SyncState {
  return { status: "idle" };
}

export function loadSyncState(): SyncState {
  const path = getSyncStatePath();
  if (!existsSync(path)) {
    return getDefaultState();
  }

  try {
    return {
      ...getDefaultState(),
      ...(JSON.parse(readFileSync(path, "utf-8")) as Partial<SyncState>),
    };
  } catch {
    return getDefaultState();
  }
}

export function saveSyncState(next: SyncState): void {
  ensureAppDirs();
  writePrivateFile(getSyncStatePath(), `${JSON.stringify(next, null, 2)}\n`);
}

export function markSyncStarted(source: SyncSource): void {
  const current = loadSyncState();
  saveSyncState({
    ...current,
    pid: process.pid,
    lastAttemptAt: new Date().toISOString(),
    lastSource: source,
    status: "syncing",
  });
}

export interface MarkSyncSucceededOptions {
  rebuild?: boolean;
  removedBuckets?: number;
  removedSessions?: number;
}

export function markSyncSucceeded(
  source: SyncSource,
  result: { buckets: number; sessions: number },
  options?: MarkSyncSucceededOptions,
): void {
  const now = new Date().toISOString();
  const current = loadSyncState();
  const removedBuckets = Math.max(0, options?.removedBuckets ?? 0);
  const removedSessions = Math.max(0, options?.removedSessions ?? 0);

  let pendingRebuildHint = current.pendingRebuildHint;
  if (options?.rebuild) {
    pendingRebuildHint = undefined;
  } else if (removedBuckets > 0 || removedSessions > 0) {
    pendingRebuildHint = {
      removedBuckets:
        (current.pendingRebuildHint?.removedBuckets ?? 0) + removedBuckets,
      removedSessions:
        (current.pendingRebuildHint?.removedSessions ?? 0) + removedSessions,
      detectedAt: now,
    };
  }

  saveSyncState({
    ...current,
    lastCompletedAt: now,
    lastError: undefined,
    lastFailureAt: undefined,
    lastResult: result,
    lastSource: source,
    lastSuccessAt: now,
    pendingRebuildHint,
    pid: undefined,
    status: "idle",
  });
}

export function markSyncFailed(
  source: SyncSource,
  error: string,
  status: Extract<SyncStateStatus, "auth_error" | "error" | "skipped_locked">,
): void {
  const now = new Date().toISOString();
  const current = loadSyncState();
  saveSyncState({
    ...current,
    lastCompletedAt: now,
    lastError: error,
    lastFailureAt: now,
    lastSource: source,
    pid: undefined,
    status,
  });
}
