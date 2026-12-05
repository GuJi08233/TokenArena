import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { ensureAppDirs, getSyncLockPath } from "./paths";
import type { SyncSource } from "./state";

export const SYNC_LOCK_TIMEOUT_MS = 10 * 60_000;

interface LockMetadata {
  createdAt: string;
  startedAt?: string;
  pid: number;
  source: SyncSource;
}

export interface SyncLock {
  release(): void;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

function readLockMetadata(lockPath: string): LockMetadata | null {
  if (!existsSync(lockPath)) {
    return null;
  }

  try {
    return JSON.parse(readFileSync(lockPath, "utf-8")) as LockMetadata;
  } catch {
    return null;
  }
}

function isLockExpired(metadata: LockMetadata, now = Date.now()): boolean {
  const timestamp = metadata.startedAt ?? metadata.createdAt;
  const startedMs = Date.parse(timestamp);
  if (!Number.isFinite(startedMs)) {
    return true;
  }
  return now - startedMs > SYNC_LOCK_TIMEOUT_MS;
}

function removeStaleLock(lockPath: string, now = Date.now()): void {
  const metadata = readLockMetadata(lockPath);
  if (!metadata) {
    rmSync(lockPath, { force: true });
    return;
  }

  if (!isProcessAlive(metadata.pid) || isLockExpired(metadata, now)) {
    rmSync(lockPath, { force: true });
  }
}

export function tryAcquireSyncLock(source: SyncSource): SyncLock | null {
  ensureAppDirs();
  const lockPath = getSyncLockPath();

  try {
    const nowIso = new Date().toISOString();
    const fd = openSync(lockPath, "wx", 0o600);
    const metadata: LockMetadata = {
      createdAt: nowIso,
      startedAt: nowIso,
      pid: process.pid,
      source,
    };
    writeFileSync(fd, JSON.stringify(metadata, null, 2));
    closeSync(fd);

    return {
      release() {
        rmSync(lockPath, { force: true });
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw error;
    }
  }

  removeStaleLock(lockPath);

  try {
    const nowIso = new Date().toISOString();
    const fd = openSync(lockPath, "wx", 0o600);
    const metadata: LockMetadata = {
      createdAt: nowIso,
      startedAt: nowIso,
      pid: process.pid,
      source,
    };
    writeFileSync(fd, JSON.stringify(metadata, null, 2));
    closeSync(fd);

    return {
      release() {
        rmSync(lockPath, { force: true });
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return null;
    }
    throw error;
  }
}

export function describeExistingSyncLock(): string | null {
  const metadata = readLockMetadata(getSyncLockPath());
  if (!metadata) {
    return null;
  }

  return `pid=${metadata.pid}, source=${metadata.source}, createdAt=${metadata.createdAt}`;
}
