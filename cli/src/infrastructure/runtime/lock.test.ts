import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../../testing/temp-dir";

describe("runtime/lock", () => {
  const originalStateHome = process.env.XDG_STATE_HOME;
  const originalRuntimeDir = process.env.XDG_RUNTIME_DIR;
  const makeTempDir = useTempDirs();

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    if (originalStateHome !== undefined) {
      process.env.XDG_STATE_HOME = originalStateHome;
    } else {
      delete process.env.XDG_STATE_HOME;
    }
    if (originalRuntimeDir !== undefined) {
      process.env.XDG_RUNTIME_DIR = originalRuntimeDir;
    } else {
      delete process.env.XDG_RUNTIME_DIR;
    }
  });

  async function importLock() {
    return await import("./lock");
  }

  it("tryAcquireSyncLock succeeds on first call", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { tryAcquireSyncLock } = await importLock();
    const lock = tryAcquireSyncLock("manual");
    expect(lock).not.toBeNull();
    lock?.release();
  });

  it("lock can be re-acquired after release", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { tryAcquireSyncLock } = await importLock();
    const lock1 = tryAcquireSyncLock("manual");
    expect(lock1).not.toBeNull();
    lock1?.release();
    const lock2 = tryAcquireSyncLock("daemon");
    expect(lock2).not.toBeNull();
    lock2?.release();
  });

  it("second acquisition returns null when locked", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { tryAcquireSyncLock } = await importLock();
    const lock1 = tryAcquireSyncLock("manual");
    expect(lock1).not.toBeNull();
    const lock2 = tryAcquireSyncLock("daemon");
    expect(lock2).toBeNull();
    lock1?.release();
  });

  it("describeExistingSyncLock returns null when no lock", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { describeExistingSyncLock } = await importLock();
    expect(describeExistingSyncLock()).toBeNull();
  });

  it("describeExistingSyncLock returns description when locked", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { tryAcquireSyncLock, describeExistingSyncLock } = await importLock();
    const lock = tryAcquireSyncLock("manual");
    expect(lock).not.toBeNull();
    const desc = describeExistingSyncLock();
    expect(desc).not.toBeNull();
    expect(desc).toContain(`pid=${process.pid}`);
    expect(desc).toContain("source=manual");
    lock?.release();
  });

  it("releases stale lock from dead process", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    // Create a lock file with a PID that doesn't exist
    const { getSyncLockPath } = await import("./paths");
    const lockPath = getSyncLockPath();
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(tmp, "tokenarena"), { recursive: true });
    writeFileSync(
      lockPath,
      JSON.stringify({
        createdAt: new Date().toISOString(),
        pid: 999999999,
        source: "manual",
      }),
    );
    const { tryAcquireSyncLock } = await importLock();
    const lock = tryAcquireSyncLock("daemon");
    // Should succeed because the stale lock should be cleaned up
    expect(lock).not.toBeNull();
    lock?.release();
  });

  it("reclaims locks older than SYNC_LOCK_TIMEOUT_MS even if PID is alive", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { getSyncLockPath } = await import("./paths");
    const { SYNC_LOCK_TIMEOUT_MS, tryAcquireSyncLock } = await importLock();
    const lockPath = getSyncLockPath();
    const { mkdirSync, readFileSync } = await import("node:fs");
    mkdirSync(join(tmp, "tokenarena"), { recursive: true });
    const expiredAt = new Date(
      Date.now() - SYNC_LOCK_TIMEOUT_MS - 5_000,
    ).toISOString();
    writeFileSync(
      lockPath,
      JSON.stringify({
        createdAt: expiredAt,
        startedAt: expiredAt,
        pid: process.pid,
        source: "daemon",
      }),
    );

    const lock = tryAcquireSyncLock("desktop");
    expect(lock).not.toBeNull();
    const written = JSON.parse(readFileSync(lockPath, "utf-8")) as {
      startedAt?: string;
      source?: string;
      token?: string;
    };
    expect(written.startedAt).toBeTruthy();
    expect(written.source).toBe("desktop");
    expect(typeof written.token).toBe("string");
    lock?.release();
  });

  it("does not allow a previous holder's release() to unlink a lock reclaimed by another owner", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { getSyncLockPath } = await import("./paths");
    const { SYNC_LOCK_TIMEOUT_MS, tryAcquireSyncLock } = await importLock();
    const { existsSync, readFileSync } = await import("node:fs");
    const lockPath = getSyncLockPath();

    const lock1 = tryAcquireSyncLock("manual");
    expect(lock1).not.toBeNull();

    // Simulate lock1 expiring so lock2 can legitimately reclaim it.
    const originalMeta = JSON.parse(readFileSync(lockPath, "utf-8")) as {
      token: string;
    };
    const expiredAt = new Date(
      Date.now() - SYNC_LOCK_TIMEOUT_MS - 5_000,
    ).toISOString();
    writeFileSync(
      lockPath,
      JSON.stringify({
        createdAt: expiredAt,
        startedAt: expiredAt,
        pid: process.pid,
        source: "manual",
        token: originalMeta.token,
      }),
    );

    const lock2 = tryAcquireSyncLock("daemon");
    expect(lock2).not.toBeNull();
    const reclaimedMeta = JSON.parse(readFileSync(lockPath, "utf-8")) as {
      token: string;
    };
    expect(reclaimedMeta.token).not.toBe(originalMeta.token);

    // Late release by lock1 MUST NOT delete lock2's lockfile!
    lock1?.release();
    expect(existsSync(lockPath)).toBe(true);
    expect(tryAcquireSyncLock("desktop")).toBeNull();

    lock2?.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("treats non-positive or non-integer PIDs as invalid stale locks without signaling process groups", async () => {
    const tmp = makeTempDir("ta-lock-");
    process.env.XDG_RUNTIME_DIR = tmp;
    process.env.XDG_STATE_HOME = tmp;
    const { getSyncLockPath } = await import("./paths");
    const { describeExistingSyncLock, tryAcquireSyncLock } = await importLock();
    const { mkdirSync } = await import("node:fs");
    const lockPath = getSyncLockPath();
    mkdirSync(join(tmp, "tokenarena"), { recursive: true });

    const killSpy = vi.spyOn(process, "kill");
    try {
      for (const badPid of [0, -1, 1.5, Number.NaN]) {
        writeFileSync(
          lockPath,
          JSON.stringify({
            createdAt: new Date().toISOString(),
            startedAt: new Date().toISOString(),
            pid: badPid,
            source: "manual",
            token: "stale-token",
          }),
        );
        expect(describeExistingSyncLock()).toBeNull();
        const lock = tryAcquireSyncLock("daemon");
        expect(lock).not.toBeNull();
        lock?.release();
      }
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
  });
});
