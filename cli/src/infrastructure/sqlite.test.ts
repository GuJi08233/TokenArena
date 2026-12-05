import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  isSqliteBusyError,
  readSqliteRows,
  readSqliteRowsReadonly,
  warnWhenWalSkipped,
  withSuppressedSqliteWarning,
} from "./sqlite";

// `node:sqlite` only exists on Node 22.5+, and the CLI matrix still covers
// Node 20. There the builtin reader bails out to the sqlite3 CLI and the
// paths below never run, so they are skipped rather than rewritten against an
// external binary that may not be installed.
let sqliteModule: typeof import("node:sqlite") | null = null;
try {
  sqliteModule = await import("node:sqlite");
} catch {
  sqliteModule = null;
}

const makeTempDir = useTempDirs("tokenarena-sqlite-");

function spyOnStderr() {
  return vi.spyOn(process.stderr, "write").mockImplementation(() => true);
}

function findWalWarning(spy: ReturnType<typeof spyOnStderr>): string | null {
  for (const call of spy.mock.calls) {
    const line = String(call[0]);
    if (line.includes("write-ahead log")) return line;
  }
  return null;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("restores the warning handler after overlapping SQLite warning scopes", async () => {
  const originalEmitWarning = process.emitWarning;
  let releaseFirst: () => void = () => {};
  let releaseSecond: () => void = () => {};
  let firstStarted: () => void = () => {};
  let secondStarted: () => void = () => {};
  const firstStartedPromise = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const secondStartedPromise = new Promise<void>((resolve) => {
    secondStarted = resolve;
  });
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const first = withSuppressedSqliteWarning(async () => {
    firstStarted();
    await firstGate;
  });
  await firstStartedPromise;
  const second = withSuppressedSqliteWarning(async () => {
    secondStarted();
    await secondGate;
  });

  let handlerAfterScopes = originalEmitWarning;
  try {
    releaseFirst();
    await first;
    await secondStartedPromise;
    expect(process.emitWarning).not.toBe(originalEmitWarning);
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.allSettled([first, second]);
    handlerAfterScopes = process.emitWarning;
    process.emitWarning = originalEmitWarning;
  }
  expect(handlerAfterScopes).toBe(originalEmitWarning);
});

describe("warnWhenWalSkipped", () => {
  it("reports how many bytes the immutable read left behind", () => {
    const dbPath = join(makeTempDir(), "usage.sqlite");
    writeFileSync(dbPath, "");
    writeFileSync(`${dbPath}-wal`, "x".repeat(4152));

    const stderrSpy = spyOnStderr();
    warnWhenWalSkipped(dbPath);

    const warning = findWalWarning(stderrSpy);
    expect(warning).toContain(dbPath);
    expect(warning).toContain("4152 bytes pending");
  });

  it("stays quiet when no write-ahead log exists", () => {
    const dbPath = join(makeTempDir(), "usage.sqlite");
    writeFileSync(dbPath, "");

    const stderrSpy = spyOnStderr();
    warnWhenWalSkipped(dbPath);

    expect(findWalWarning(stderrSpy)).toBeNull();
  });

  it("stays quiet when the write-ahead log is empty", () => {
    const dbPath = join(makeTempDir(), "usage.sqlite");
    writeFileSync(dbPath, "");
    writeFileSync(`${dbPath}-wal`, "");

    const stderrSpy = spyOnStderr();
    warnWhenWalSkipped(dbPath);

    expect(findWalWarning(stderrSpy)).toBeNull();
  });

  it("never throws when the database path is unusable", () => {
    const stderrSpy = spyOnStderr();

    // A missing directory must not turn a successful read into a failure.
    expect(() =>
      warnWhenWalSkipped(join(makeTempDir(), "absent", "usage.sqlite")),
    ).not.toThrow();
    expect(findWalWarning(stderrSpy)).toBeNull();
  });
});

describe.skipIf(!sqliteModule)("readSqliteRows", () => {
  it("reads rows including ones still pending in the write-ahead log", async () => {
    const DatabaseSync = sqliteModule?.DatabaseSync;
    if (!DatabaseSync) return;

    const dbPath = join(makeTempDir(), "usage.sqlite");
    const setup = new DatabaseSync(dbPath);
    setup.exec("PRAGMA journal_mode=WAL");
    setup.exec("CREATE TABLE usage(id TEXT)");
    setup.exec("INSERT INTO usage VALUES ('checkpointed')");
    setup.close();

    // Holding this connection open keeps the row below out of the main file,
    // so the read has to consult the -wal to see it.
    const holder = new DatabaseSync(dbPath);
    holder.exec("INSERT INTO usage VALUES ('pending-in-wal')");

    const stderrSpy = spyOnStderr();
    try {
      const rows = await readSqliteRows<{ id: string }>(
        dbPath,
        "SELECT id FROM usage",
      );

      expect(rows.map((row) => row.id)).toEqual([
        "checkpointed",
        "pending-in-wal",
      ]);
      // The read-write path sees the WAL, so there is nothing to warn about.
      expect(findWalWarning(stderrSpy)).toBeNull();
    } finally {
      holder.close();
    }
  });

  it("propagates query errors instead of retrying the fallback", async () => {
    const DatabaseSync = sqliteModule?.DatabaseSync;
    if (!DatabaseSync) return;

    const dbPath = join(makeTempDir(), "usage.sqlite");
    const setup = new DatabaseSync(dbPath);
    setup.exec("CREATE TABLE usage(id TEXT)");
    setup.close();

    await expect(
      readSqliteRows(dbPath, "SELECT id FROM missing_table"),
    ).rejects.toThrow(/no such table/i);
  });

  it("classifies SQLITE_BUSY/locked errors and falls back to a temp snapshot when exclusively locked", async () => {
    expect(isSqliteBusyError(new Error("database is locked"))).toBe(true);
    expect(
      isSqliteBusyError(
        Object.assign(new Error("busy"), { code: "SQLITE_BUSY" }),
      ),
    ).toBe(true);
    expect(isSqliteBusyError(new Error("no such table: x"))).toBe(false);

    const DatabaseSync = sqliteModule?.DatabaseSync;
    if (!DatabaseSync) return;

    const dbPath = join(makeTempDir(), "locked.sqlite");
    const setup = new DatabaseSync(dbPath);
    setup.exec("CREATE TABLE usage(id TEXT); INSERT INTO usage VALUES ('ok');");
    setup.close();

    // Hold an exclusive write transaction so a normal read with busy_timeout hits SQLITE_BUSY,
    // exercising the temporary snapshot copy fallback.
    const blocker = new DatabaseSync(dbPath);
    blocker.exec("BEGIN EXCLUSIVE; INSERT INTO usage VALUES ('uncommitted');");

    try {
      const rows = await readSqliteRowsReadonly<{ id: string }>(
        dbPath,
        "SELECT id FROM usage",
      );
      expect(rows).toEqual([{ id: "ok" }]);
    } finally {
      blocker.exec("ROLLBACK;");
      blocker.close();
    }
  }, 15_000);
});
