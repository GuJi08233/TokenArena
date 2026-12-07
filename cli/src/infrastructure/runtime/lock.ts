import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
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
  token?: string;
}

interface LockSnapshot {
  raw: string;
  metadata: LockMetadata | null;
}

export interface SyncLock {
  release(): void;
}

function isValidPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

function isProcessAlive(pid: unknown): boolean {
  if (!isValidPid(pid)) {
    return false;
  }

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ESRCH";
  }
}

function readLockSnapshot(lockPath: string): LockSnapshot | null {
  if (!existsSync(lockPath)) {
    return null;
  }

  try {
    const raw = readFileSync(lockPath, "utf-8");
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { raw, metadata: parsed as LockMetadata };
      }
      return { raw, metadata: null };
    } catch {
      return { raw, metadata: null };
    }
  } catch {
    return null;
  }
}

function readLockMetadata(lockPath: string): LockMetadata | null {
  return readLockSnapshot(lockPath)?.metadata ?? null;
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
  const snapshot = readLockSnapshot(lockPath);
  if (!snapshot) {
    return;
  }

  const { metadata } = snapshot;
  if (
    metadata &&
    isValidPid(metadata.pid) &&
    isProcessAlive(metadata.pid) &&
    !isLockExpired(metadata, now)
  ) {
    return;
  }

  // Re-verify the lock identity right before unlinking so we never evict a
  // lock freshly acquired by another process after the initial read.
  const current = readLockSnapshot(lockPath);
  if (!current) {
    return;
  }
  if (metadata?.token) {
    if (current.metadata?.token !== metadata.token) {
      return;
    }
  } else if (current.raw !== snapshot.raw) {
    return;
  }

  rmSync(lockPath, { force: true });
}

function tryPublishLock(lockPath: string, metadata: LockMetadata): boolean {
  const payload = JSON.stringify(metadata, null, 2);
  const tempPath = `${lockPath}.${process.pid}.${metadata.token}.tmp`;

  // Populate full metadata in a private temp file first, then publish
  // atomically via hard link so contenders never observe a zero-byte lockfile.
  writeFileSync(tempPath, payload, { encoding: "utf-8", mode: 0o600 });

  try {
    linkSync(tempPath, lockPath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return false;
    }
    // Fallback on filesystems that disallow hard links.
    if (
      code === "EPERM" ||
      code === "ENOTSUP" ||
      code === "EOPNOTSUPP" ||
      code === "ENOSYS" ||
      code === "EXDEV"
    ) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeFileSync(fd, payload);
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (fallbackError) {
        if ((fallbackError as NodeJS.ErrnoException).code === "EEXIST") {
          return false;
        }
        throw fallbackError;
      }
    }
    throw error;
  } finally {
    rmSync(tempPath, { force: true });
  }
}

function createLockHandle(lockPath: string, token: string): SyncLock {
  let released = false;
  return {
    release() {
      if (released) {
        return;
      }
      released = true;
      const current = readLockMetadata(lockPath);
      // Verify ownership token before unlinking so a timed-out holder never
      // deletes a lock later acquired by another process.
      if (current?.token === token) {
        rmSync(lockPath, { force: true });
      }
    },
  };
}

export function tryAcquireSyncLock(source: SyncSource): SyncLock | null {
  ensureAppDirs();
  const lockPath = getSyncLockPath();
  const nowIso = new Date().toISOString();
  const token = randomUUID();
  const metadata: LockMetadata = {
    createdAt: nowIso,
    startedAt: nowIso,
    pid: process.pid,
    source,
    token,
  };

  if (tryPublishLock(lockPath, metadata)) {
    return createLockHandle(lockPath, token);
  }

  removeStaleLock(lockPath);

  if (tryPublishLock(lockPath, metadata)) {
    return createLockHandle(lockPath, token);
  }

  return null;
}

export function describeExistingSyncLock(): string | null {
  const metadata = readLockMetadata(getSyncLockPath());
  if (!metadata || !isValidPid(metadata.pid)) {
    return null;
  }

  return `pid=${metadata.pid}, source=${metadata.source}, createdAt=${metadata.createdAt}`;
}
