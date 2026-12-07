import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCommandPath } from "../utils/command";
import { logger } from "../utils/logger";
import { ensurePrivateDir, restrictToOwner } from "./fs/private-files";
import { getStateDir } from "./runtime/paths";

type SqliteDatabaseSync<TRow = unknown> = {
  close(): void;
  exec?(sql: string): void;
  prepare(sql: string): {
    all(): TRow[];
  };
};

const SQLITE_BUSY_TIMEOUT_MS = 3000;

function applyBusyTimeout(db: SqliteDatabaseSync): void {
  if (typeof db.exec !== "function") {
    return;
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
  } catch {
    // Best effort on read-only or mock connections.
  }
}

export function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code ?? "";
  const message = error.message.toLowerCase();
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    message.includes("sqlite_busy") ||
    message.includes("sqlite_locked") ||
    message.includes("database is locked") ||
    message.includes("database table is locked") ||
    message.includes("database schema is locked")
  );
}

async function withTempSqliteSnapshot<T>(
  dbPath: string,
  run: (snapshotPath: string) => Promise<T>,
): Promise<T> {
  const scratchRoot = join(getStateDir(), "sqlite-snapshots");
  ensurePrivateDir(scratchRoot);
  const tempDir = mkdtempSync(join(scratchRoot, "snap-"));
  restrictToOwner(tempDir);
  const snapshotPath = join(tempDir, basename(dbPath));
  try {
    copyFileSync(dbPath, snapshotPath);
    restrictToOwner(snapshotPath);
    // Copy only `-wal`, NEVER `-shm`: copying a live shared-memory WAL index
    // produces torn index pages, whereas SQLite safely rebuilds `-shm` from `-wal`.
    const walSidecar = `${dbPath}-wal`;
    if (existsSync(walSidecar)) {
      try {
        const snapshotWal = `${snapshotPath}-wal`;
        copyFileSync(walSidecar, snapshotWal);
        restrictToOwner(snapshotWal);
      } catch {
        // Optional sidecar copy failure should not hide primary snapshot.
      }
    }
    return await run(snapshotPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export interface SqliteReadonlySession {
  /** True when backed by `node:sqlite`, which returns BLOB columns natively as `Uint8Array`. */
  readonly nativeBlobs: boolean;
  query<TRow>(sql: string): TRow[];
}

export type SqliteQueryRows = <TRow>(
  dbPath: string,
  query: string,
) => Promise<TRow[]>;

// process.emitWarning is global; serialize callers so overlapping SQLite reads
// cannot restore one another's temporary handler in the wrong order.
let warningScope = Promise.resolve();

export async function withSuppressedSqliteWarning<T>(
  fn: () => Promise<T>,
): Promise<T> {
  const previousScope = warningScope;
  let releaseScope: () => void = () => {};
  warningScope = new Promise<void>((resolve) => {
    releaseScope = resolve;
  });
  await previousScope;
  const originalEmitWarning = process.emitWarning;

  process.emitWarning = ((
    warning: string | Error,
    ...args: unknown[]
  ): void => {
    const warningName =
      typeof warning === "string"
        ? typeof args[0] === "string"
          ? args[0]
          : ""
        : warning.name;
    const warningMessage =
      typeof warning === "string" ? warning : warning.message;

    if (
      warningName === "ExperimentalWarning" &&
      warningMessage.includes("SQLite")
    ) {
      return;
    }

    (
      originalEmitWarning as (
        warning: string | Error,
        ...warningArgs: unknown[]
      ) => void
    ).call(process, warning, ...args);
  }) as typeof process.emitWarning;

  try {
    return await fn();
  } finally {
    process.emitWarning = originalEmitWarning;
    releaseScope();
  }
}

/**
 * The immutable fallback promises SQLite the file cannot change, so SQLite
 * reads the main database alone and skips the write-ahead log. Anything not yet
 * checkpointed is invisible, and SQLite treats that as success rather than an
 * error, so warn instead of letting the usage silently come up short. Reading
 * the WAL would need a writable directory, which is exactly what this fallback
 * exists to work around, so there is nothing to recover here.
 *
 * Exported for tests: forcing the fallback from the outside needs an
 * unwritable database directory, and how SQLite reacts to one differs per
 * platform, so the warning is covered directly instead.
 */
export function warnWhenWalSkipped(dbPath: string): void {
  try {
    const pendingBytes = statSync(`${dbPath}-wal`).size;
    if (pendingBytes > 0) {
      logger.warn(
        `${dbPath} was read without its write-ahead log (${pendingBytes} bytes pending), so the newest records may be missing. This happens when the database directory is not writable.`,
      );
    }
  } catch {
    // No -wal file means nothing was skipped. A stat failure must never turn a
    // successful read into a failed one, so it is swallowed either way.
  }
}

async function loadBuiltinSqlite(): Promise<{
  DatabaseSync: new (
    location: string,
    options?: { readOnly: boolean },
  ) => SqliteDatabaseSync;
} | null> {
  return withSuppressedSqliteWarning(async () => {
    const sqliteModuleId = "node:sqlite";
    try {
      return (await import(sqliteModuleId)) as {
        DatabaseSync: new (
          location: string,
          options?: { readOnly: boolean },
        ) => SqliteDatabaseSync;
      };
    } catch (err) {
      const error = err as NodeJS.ErrnoException;
      const message = (err as Error).message;
      if (
        error.code === "ERR_UNKNOWN_BUILTIN_MODULE" ||
        message.includes("node:sqlite")
      ) {
        return null;
      }

      throw err;
    }
  });
}

async function readSqliteRowsWithBuiltin<TRow>(
  dbPath: string,
  query: string,
): Promise<TRow[] | null> {
  const sqlite = await loadBuiltinSqlite();
  if (!sqlite) {
    return null;
  }

  const immutableLocation = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
  const locations = [dbPath, immutableLocation];
  let lastError: unknown = null;

  for (const location of locations) {
    let db: SqliteDatabaseSync | null = null;
    try {
      db = new sqlite.DatabaseSync(location);
      applyBusyTimeout(db);
      const rows = db.prepare(query).all() as TRow[];
      if (location === immutableLocation) {
        warnWhenWalSkipped(dbPath);
      }
      return rows;
    } catch (err) {
      lastError = err;
      const error = err as NodeJS.ErrnoException;
      const message = (err as Error).message;
      if (
        error.code === "ERR_SQLITE_ERROR" &&
        message.includes("unable to open database file")
      ) {
        continue;
      }

      throw err;
    } finally {
      db?.close();
    }
  }

  throw lastError;
}

/**
 * sqlite3 programs to try, in order: `TOKEN_ARENA_SQLITE3` first, then the
 * `sqlite3` on PATH. Bare names resolve through `resolveCommandPath`, so the
 * current directory is never searched on Windows.
 */
export function getSqliteCliCandidates(): string[] {
  const candidates = [process.env.TOKEN_ARENA_SQLITE3, "sqlite3", "sqlite3.exe"]
    .filter((value): value is string => Boolean(value))
    .map((command) => resolveCommandPath(command))
    .filter((value): value is string => value !== null);

  return Array.from(new Set(candidates));
}

export function readSqliteRowsWithCli<TRow>(
  dbPath: string,
  query: string,
  readOnly = false,
): TRow[] {
  const candidates = getSqliteCliCandidates();

  let lastError: Error | null = null;

  for (const command of candidates) {
    try {
      const args = [
        ...(readOnly ? ["-readonly"] : []),
        "-cmd",
        `.timeout ${SQLITE_BUSY_TIMEOUT_MS}`,
        "-json",
        dbPath,
        query,
      ];
      const output = execFileSync(command, args, {
        encoding: "utf-8",
        maxBuffer: 100 * 1024 * 1024,
        timeout: 30000,
        windowsHide: true,
      }).trim();

      if (!output || output === "[]") {
        return [];
      }

      return JSON.parse(output) as TRow[];
    } catch (err) {
      lastError = err as Error;
      const nodeError = err as NodeJS.ErrnoException & { status?: number };
      if (nodeError.status === 127 || nodeError.code === "ENOENT") {
        continue;
      }

      throw err;
    }
  }

  throw new Error(
    `sqlite3 CLI not found. Install sqlite3 or set TOKEN_ARENA_SQLITE3 to its full path. Last error: ${
      lastError?.message || "not found"
    }`,
  );
}

type ReadOnlyBuiltinSqlite = {
  DatabaseSync: new (
    location: string,
    options: { readOnly: boolean },
  ) => SqliteDatabaseSync;
};

let cachedReadOnlyBuiltin: ReadOnlyBuiltinSqlite | null | undefined;

/** Test helper: clears the memoized `node:sqlite` readOnly capability probe. */
export function resetSqliteReadonlyCacheForTests(): void {
  cachedReadOnlyBuiltin = undefined;
}

async function loadReadOnlyBuiltinSqlite(): Promise<ReadOnlyBuiltinSqlite | null> {
  if (cachedReadOnlyBuiltin !== undefined) {
    return cachedReadOnlyBuiltin;
  }

  const resolved = await withSuppressedSqliteWarning(async () => {
    const sqliteModuleId = "node:sqlite";
    let sqlite: ReadOnlyBuiltinSqlite;
    try {
      sqlite = await import(sqliteModuleId);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ERR_UNKNOWN_BUILTIN_MODULE"
      ) {
        throw error;
      }
      return null;
    }

    // Early node:sqlite versions (e.g. Node 22.11 with --experimental-sqlite)
    // silently ignore readOnly. Probe option recognition only in memory, never
    // on the user's database. Memory databases themselves are always writable.
    let supportsReadOnly = false;
    const probe = new sqlite.DatabaseSync(":memory:", {
      get readOnly() {
        supportsReadOnly = true;
        return false;
      },
    });
    probe.close();
    if (!supportsReadOnly) {
      return null;
    }

    return sqlite;
  });

  cachedReadOnlyBuiltin = resolved;
  return resolved;
}

/**
 * Open a live SQLite database read-only once and run multiple queries against
 * the same handle, without writes or an immutable fallback that loses WAL.
 *
 * Warning suppression is scoped only to loading `node:sqlite` and probing its
 * `readOnly` support, so concurrent parsers do not serialize on disk queries.
 */
export async function withSqliteReadonlySession<T>(
  dbPath: string,
  run: (session: SqliteReadonlySession) => T | Promise<T>,
): Promise<T> {
  try {
    return await withSqliteReadonlySessionDirect(dbPath, run);
  } catch (error) {
    if (!isSqliteBusyError(error) || !existsSync(dbPath)) {
      throw error;
    }
    return withTempSqliteSnapshot(dbPath, (snapshotPath) =>
      withSqliteReadonlySessionDirect(snapshotPath, run),
    );
  }
}

async function withSqliteReadonlySessionDirect<T>(
  dbPath: string,
  run: (session: SqliteReadonlySession) => T | Promise<T>,
): Promise<T> {
  const builtin = await loadReadOnlyBuiltinSqlite();

  if (!builtin) {
    return run({
      nativeBlobs: false,
      query: <TRow>(sql: string) =>
        readSqliteRowsWithCli<TRow>(dbPath, sql, true),
    });
  }

  const db = new builtin.DatabaseSync(dbPath, { readOnly: true });
  try {
    applyBusyTimeout(db);
    return await run({
      nativeBlobs: true,
      query: <TRow>(sql: string) => db.prepare(sql).all() as TRow[],
    });
  } finally {
    db.close();
  }
}

/** Read a live database without writes or an immutable fallback that loses WAL. */
export async function readSqliteRowsReadonly<TRow>(
  dbPath: string,
  query: string,
): Promise<TRow[]> {
  return withSqliteReadonlySession(dbPath, (session) =>
    session.query<TRow>(query),
  );
}

/**
 * Open a SQLite database once for multiple queries (matching `readSqliteRows`
 * semantics with immutable fallback when the directory is unwritable).
 */
export async function withSqliteSession<T>(
  dbPath: string,
  run: (session: SqliteReadonlySession) => T | Promise<T>,
): Promise<T> {
  try {
    return await withSqliteSessionDirect(dbPath, run);
  } catch (error) {
    if (!isSqliteBusyError(error) || !existsSync(dbPath)) {
      throw error;
    }
    return withTempSqliteSnapshot(dbPath, (snapshotPath) =>
      withSqliteSessionDirect(snapshotPath, run),
    );
  }
}

async function withSqliteSessionDirect<T>(
  dbPath: string,
  run: (session: SqliteReadonlySession) => T | Promise<T>,
): Promise<T> {
  const sqlite = await loadBuiltinSqlite();
  if (!sqlite) {
    return run({
      nativeBlobs: false,
      query: <TRow>(sql: string) => readSqliteRowsWithCli<TRow>(dbPath, sql),
    });
  }

  const immutableLocation = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
  const locations = [dbPath, immutableLocation];
  let lastError: unknown = null;

  for (const location of locations) {
    let db: SqliteDatabaseSync | null = null;
    try {
      const openDb = new sqlite.DatabaseSync(location);
      db = openDb;
      applyBusyTimeout(openDb);
      const result = await run({
        nativeBlobs: true,
        query: <TRow>(sql: string) => openDb.prepare(sql).all() as TRow[],
      });
      if (location === immutableLocation) {
        warnWhenWalSkipped(dbPath);
      }
      return result;
    } catch (err) {
      lastError = err;
      const error = err as NodeJS.ErrnoException;
      const message = (err as Error).message;
      if (
        error.code === "ERR_SQLITE_ERROR" &&
        message.includes("unable to open database file")
      ) {
        continue;
      }
      throw err;
    } finally {
      db?.close();
    }
  }

  throw lastError;
}

export async function readSqliteRows<TRow>(
  dbPath: string,
  query: string,
): Promise<TRow[]> {
  try {
    const builtinRows = await readSqliteRowsWithBuiltin<TRow>(dbPath, query);
    return builtinRows ?? readSqliteRowsWithCli<TRow>(dbPath, query);
  } catch (error) {
    if (!isSqliteBusyError(error) || !existsSync(dbPath)) {
      throw error;
    }
    return withTempSqliteSnapshot(dbPath, async (snapshotPath) => {
      const builtinRows = await readSqliteRowsWithBuiltin<TRow>(
        snapshotPath,
        query,
      );
      return builtinRows ?? readSqliteRowsWithCli<TRow>(snapshotPath, query);
    });
  }
}
