import { createHash, type Hash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { ParseResult, TokenUsageEntry } from "../domain/types";
import {
  ensurePrivateDir,
  writePrivateFile,
} from "../infrastructure/fs/private-files";
import { getCliVersion } from "../infrastructure/runtime/cli-version";
import { getStateDir } from "../infrastructure/runtime/paths";
import type { FileParseCache, ParseCacheInputs } from "../parsers/types";

/**
 * Bump when the cached shape changes. Old files then fail to match and the
 * tool falls back to a full scan instead of being read with the wrong meaning.
 */
const CACHE_FORMAT_VERSION = 3;
const FILE_CACHE_FORMAT_VERSION = 3;

/**
 * A file modified within this window is treated as still changing.
 *
 * Some filesystems only keep whole-second mtimes, so two writes inside the same
 * second that happen to leave the size unchanged would produce an identical
 * fingerprint. Refusing to trust a fingerprint that includes a very fresh file
 * closes that window. It costs nothing in practice: the tool a user is actively
 * working in is exactly the one whose files must be re-read anyway.
 */
const SETTLE_MS = 5_000;

/** SQLite database header size (includes file change counter & schema cookie). */
const SQLITE_HEADER_BYTES = 100;
/** SQLite WAL header size (includes checkpoint sequence & salt values). */
const SQLITE_WAL_HEADER_BYTES = 32;
/** Tail bytes of a WAL file (captures the latest committed frame checksums). */
const SQLITE_WAL_TAIL_BYTES = 64;
/** Leading bytes of a SQLite `-shm` WAL-index file (detects post-checkpoint frame reuse). */
const SQLITE_SHM_HEADER_BYTES = 128;

type CacheEnvelope = {
  formatVersion: number;
  fingerprint: string;
  result: ParseResult;
};

function getParseCacheDir(): string {
  return join(getStateDir(), "parse-cache");
}

/** Cache files are keyed by tool id, which is a registry slug, not user input. */
export function getParseCachePath(toolId: string): string {
  return join(getParseCacheDir(), `${toolId}.json`);
}

function createFingerprintHash(): Hash {
  const hash = createHash("sha256");
  // The version covers parsing logic changes, the hostname is baked into every
  // bucket by `aggregateToBuckets`.
  hash.update(`v${CACHE_FORMAT_VERSION}\u0000`);
  hash.update(`${getCliVersion()}\u0000`);
  hash.update(`${hostname()}\u0000`);
  return hash;
}

function readFileSlice(
  filePath: string,
  offset: number,
  length: number,
): Buffer | null {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }
}

function updateRegularFilesHash(
  hash: Hash,
  files: string[],
  now: number,
): boolean {
  // Sorted so an unstable directory read order cannot invalidate the cache.
  for (const file of [...new Set(files)].sort()) {
    let stats: { mtimeMs: number; size: number };

    try {
      stats = statSync(file);
    } catch {
      return false;
    }

    if (now - stats.mtimeMs < SETTLE_MS) {
      return false;
    }

    hash.update(`${file}\u0000${stats.mtimeMs}\u0000${stats.size}\u0000`);
  }

  return true;
}

function updateSqliteDbsHash(
  hash: Hash,
  sqliteDbs: string[],
  now: number,
): boolean {
  hash.update("sqlite\u0000");

  for (const dbPath of [...new Set(sqliteDbs)].sort()) {
    let dbStats: { mtimeMs: number; size: number };
    try {
      dbStats = statSync(dbPath);
    } catch {
      return false;
    }

    if (now - dbStats.mtimeMs < SETTLE_MS) {
      return false;
    }

    // Read the SQLite header so in-place writes with unchanged size/coarse mtime
    // still invalidate the fingerprint via the file change counter.
    const dbHeader = readFileSlice(
      dbPath,
      0,
      Math.min(dbStats.size, SQLITE_HEADER_BYTES),
    );
    if (!dbHeader) {
      return false;
    }

    hash.update(`${dbPath}\u0000${dbStats.mtimeMs}\u0000${dbStats.size}\u0000`);
    hash.update(dbHeader);
    hash.update("\u0000");

    // An active rollback journal means an in-flight/unrecovered transaction.
    const journalPath = `${dbPath}-journal`;
    try {
      const journalStats = statSync(journalPath);
      if (journalStats.size > 0 || now - journalStats.mtimeMs < SETTLE_MS) {
        return false;
      }
      hash.update(`journal:empty\u0000${journalStats.mtimeMs}\u0000`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
      hash.update("journal:absent\u0000");
    }

    // WAL files hold committed rows not yet checkpointed into the main DB.
    // Include stat metadata plus the WAL header (salts/checkpoint seq) and tail
    // bytes (latest frame checksums) so WAL resets/overwrites are caught too.
    const walPath = `${dbPath}-wal`;
    try {
      const walStats = statSync(walPath);
      if (now - walStats.mtimeMs < SETTLE_MS) {
        return false;
      }
      const walHeader = readFileSlice(
        walPath,
        0,
        Math.min(walStats.size, SQLITE_WAL_HEADER_BYTES),
      );
      if (!walHeader) {
        return false;
      }
      const tailOffset = Math.max(0, walStats.size - SQLITE_WAL_TAIL_BYTES);
      const walTail = readFileSlice(
        walPath,
        tailOffset,
        Math.min(walStats.size, SQLITE_WAL_TAIL_BYTES),
      );
      if (!walTail) {
        return false;
      }
      hash.update(`wal:${walStats.mtimeMs}\u0000${walStats.size}\u0000`);
      hash.update(walHeader);
      hash.update("\u0000");
      hash.update(walTail);
      hash.update("\u0000");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
      hash.update("wal:absent\u0000");
    }

    // Include the leading bytes of the `-shm` WAL-index file when present to
    // detect post-checkpoint WAL frame reuse that leaves `-wal` size/tail unchanged.
    const shmPath = `${dbPath}-shm`;
    try {
      const shmStats = statSync(shmPath);
      if (now - shmStats.mtimeMs < SETTLE_MS) {
        return false;
      }
      const shmHeader = readFileSlice(
        shmPath,
        0,
        Math.min(shmStats.size, SQLITE_SHM_HEADER_BYTES),
      );
      if (!shmHeader) {
        return false;
      }
      hash.update(`shm:${shmStats.mtimeMs}\u0000${shmStats.size}\u0000`);
      hash.update(shmHeader);
      hash.update("\u0000");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return false;
      }
      hash.update("shm:absent\u0000");
    }
  }

  return true;
}

/**
 * Fingerprint the inputs a parser would read.
 *
 * Returns `null` when the scan must not be cached — an unreadable entry (the
 * file list no longer matches the filesystem) or one that was just written.
 * A `null` fingerprint never matches and is never stored, so the caller simply
 * parses as it always did.
 */
export function computeScanFingerprint(
  files: string[],
  now = Date.now(),
): string | null {
  const hash = createFingerprintHash();
  if (!updateRegularFilesHash(hash, files, now)) {
    return null;
  }
  return hash.digest("hex");
}

/**
 * Fingerprint mixed plain-file and SQLite/WAL inputs for cache lookup.
 */
export function computeCompositeFingerprint(
  inputs: ParseCacheInputs,
  now = Date.now(),
): string | null {
  const files = inputs.files ?? [];
  const sqliteDbs = inputs.sqliteDbs ?? [];

  const hash = createFingerprintHash();
  if (!updateRegularFilesHash(hash, files, now)) {
    return null;
  }
  if (!updateSqliteDbsHash(hash, sqliteDbs, now)) {
    return null;
  }
  return hash.digest("hex");
}

/**
 * Lightweight per-file fingerprint for incremental file-level caching.
 * Returns `null` if the file is missing or was modified within `SETTLE_MS`.
 */
export function computeFileFingerprint(
  filePath: string,
  now = Date.now(),
): string | null {
  let stats: { mtimeMs: number; size: number };
  try {
    stats = statSync(filePath);
  } catch {
    return null;
  }
  if (now - stats.mtimeMs < SETTLE_MS) {
    return null;
  }
  return `${stats.mtimeMs}:${stats.size}`;
}

/**
 * WAL-aware fingerprint for a single SQLite database file (for per-DB
 * incremental caching such as Antigravity's one-DB-per-conversation store).
 */
export function computeWalDbFingerprint(
  dbPath: string,
  now = Date.now(),
): string | null {
  const hash = createHash("sha256");
  if (!updateSqliteDbsHash(hash, [dbPath], now)) {
    return null;
  }
  return hash.digest("hex");
}

type FileCacheEnvelope = {
  formatVersion: number;
  cliVersion: string;
  entries: Record<string, { fingerprint: string; value: unknown }>;
};

export function getFileParseCachePath(toolId: string): string {
  return join(getParseCacheDir(), "files", `${toolId}.json`);
}

/**
 * Load a per-file incremental cache for a tool.
 *
 * Invalidated automatically when the CLI version or format version changes.
 * Disk read/write failures degrade silently to cache misses.
 */
export function createFileParseCache(toolId: string): FileParseCache {
  const cliVersion = getCliVersion();
  const cachePath = getFileParseCachePath(toolId);
  let entries: Record<string, { fingerprint: string; value: unknown }> = {};
  let dirty = false;

  try {
    const raw = JSON.parse(
      readFileSync(cachePath, "utf-8"),
    ) as Partial<FileCacheEnvelope>;
    if (
      raw.formatVersion === FILE_CACHE_FORMAT_VERSION &&
      raw.cliVersion === cliVersion &&
      raw.entries &&
      typeof raw.entries === "object" &&
      !Array.isArray(raw.entries)
    ) {
      entries = raw.entries;
    }
  } catch {
    // Missing or corrupt per-file cache starts empty.
  }

  return {
    get<T>(key: string, fingerprint: string | null): T | undefined {
      if (!fingerprint) return undefined;
      const entry = entries[key];
      if (!entry || entry.fingerprint !== fingerprint) {
        return undefined;
      }
      return entry.value as T;
    },

    set<T>(key: string, fingerprint: string | null, value: T): void {
      if (!fingerprint) return;
      const current = entries[key];
      if (current && current.fingerprint === fingerprint) {
        return;
      }
      entries[key] = { fingerprint, value };
      dirty = true;
    },

    prune(activeKeys: ReadonlySet<string>): void {
      for (const key of Object.keys(entries)) {
        if (!activeKeys.has(key)) {
          delete entries[key];
          dirty = true;
        }
      }
    },

    flush(): void {
      if (!dirty) return;
      const envelope: FileCacheEnvelope = {
        formatVersion: FILE_CACHE_FORMAT_VERSION,
        cliVersion,
        entries,
      };
      try {
        ensurePrivateDir(join(getParseCacheDir(), "files"));
        writePrivateFile(cachePath, JSON.stringify(envelope));
        dirty = false;
      } catch {
        // Cache persistence is best-effort.
      }
    },
  };
}

/**
 * Previously cached result for this tool, if it was produced from these inputs.
 *
 * Anything unexpected — missing file, unreadable JSON, older format, different
 * fingerprint — returns `null` and the caller re-parses.
 */
export function loadCachedParseResult(
  toolId: string,
  fingerprint: string | null,
): ParseResult | null {
  if (!fingerprint) {
    return null;
  }

  try {
    const envelope = JSON.parse(
      readFileSync(getParseCachePath(toolId), "utf-8"),
    ) as Partial<CacheEnvelope>;

    if (
      envelope.formatVersion !== CACHE_FORMAT_VERSION ||
      envelope.fingerprint !== fingerprint ||
      !Array.isArray(envelope.result?.buckets) ||
      !Array.isArray(envelope.result?.sessions)
    ) {
      return null;
    }

    return {
      buckets: envelope.result.buckets,
      sessions: envelope.result.sessions,
    };
  } catch {
    return null;
  }
}

/**
 * Store a freshly parsed result against its fingerprint.
 *
 * Never stores an incomplete scan: the upload treats each tool's buckets as a
 * full snapshot, so replaying a partial one would overwrite complete remote
 * counts. Write failures are ignored — the cache is an optimization.
 */
export function saveCachedParseResult(
  toolId: string,
  fingerprint: string | null,
  result: ParseResult,
): void {
  // A partial result would come back from the cache without that mark, and
  // a rebuild would then drop the withheld usage remotely.
  if (!fingerprint || result.incomplete || result.partial) {
    return;
  }

  const envelope: CacheEnvelope = {
    formatVersion: CACHE_FORMAT_VERSION,
    fingerprint,
    result: { buckets: result.buckets, sessions: result.sessions },
  };

  try {
    ensurePrivateDir(getParseCacheDir());
    writePrivateFile(getParseCachePath(toolId), JSON.stringify(envelope));
  } catch {
    // A cache that cannot be written just means the next sync rescans.
  }
}

export const RAW_ENTRY_RETENTION_DAYS = 90;
const RAW_ENTRY_RETENTION_MS = RAW_ENTRY_RETENTION_DAYS * 24 * 60 * 60_000;

export interface CachedRequestEntry {
  ts: number;
  source: string;
  model: string;
  project: string;
  sessionId?: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  durationMs?: number;
  ttftMs?: number;
  timingEstimated?: boolean;
}

type RawEntriesCacheEnvelope = {
  formatVersion: number;
  fingerprint: string;
  entries: CachedRequestEntry[];
};

export function getRawEntriesCachePath(toolId: string): string {
  return join(getParseCacheDir(), "desktop-entries", `${toolId}.json`);
}

export function toCachedRequestEntry(
  entry: TokenUsageEntry,
): CachedRequestEntry | null {
  const ts = entry.timestamp.getTime();
  if (!Number.isFinite(ts)) {
    return null;
  }
  const inputTokens = entry.inputTokens || 0;
  const outputTokens = entry.outputTokens || 0;
  const cachedTokens = entry.cachedTokens || 0;
  const cacheCreationTokens = entry.cacheCreationTokens ?? 0;
  const reasoningTokens = entry.reasoningTokens || 0;
  const durationMs =
    typeof entry.durationMs === "number" &&
    Number.isFinite(entry.durationMs) &&
    entry.durationMs > 0
      ? Math.round(entry.durationMs)
      : undefined;
  const ttftMs =
    typeof entry.ttftMs === "number" &&
    Number.isFinite(entry.ttftMs) &&
    entry.ttftMs >= 0 &&
    (durationMs === undefined || entry.ttftMs <= durationMs)
      ? Math.round(entry.ttftMs)
      : undefined;
  return {
    ts,
    source: entry.source,
    model: entry.model || "unknown",
    project: entry.project || "unknown",
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    inputTokens,
    outputTokens,
    cachedTokens,
    cacheCreationTokens,
    reasoningTokens,
    totalTokens:
      inputTokens +
      outputTokens +
      cachedTokens +
      cacheCreationTokens +
      reasoningTokens,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(entry.timingEstimated ? { timingEstimated: true } : {}),
  };
}

export function filterRetainedRawEntries(
  entries: CachedRequestEntry[],
  now = Date.now(),
): CachedRequestEntry[] {
  const cutoff = now - RAW_ENTRY_RETENTION_MS;
  return entries.filter((entry) => entry.ts >= cutoff);
}

export function loadCachedRawEntries(
  toolId: string,
  fingerprint: string | null,
  now = Date.now(),
): CachedRequestEntry[] | null {
  if (!fingerprint) {
    return null;
  }

  try {
    const envelope = JSON.parse(
      readFileSync(getRawEntriesCachePath(toolId), "utf-8"),
    ) as Partial<RawEntriesCacheEnvelope>;
    if (
      envelope.formatVersion !== CACHE_FORMAT_VERSION ||
      envelope.fingerprint !== fingerprint ||
      !Array.isArray(envelope.entries)
    ) {
      return null;
    }
    return filterRetainedRawEntries(envelope.entries, now);
  } catch {
    return null;
  }
}

export function saveCachedRawEntries(
  toolId: string,
  fingerprint: string | null,
  entries: CachedRequestEntry[],
  incompleteOrPartial = false,
): void {
  if (!fingerprint || incompleteOrPartial) {
    return;
  }

  const envelope: RawEntriesCacheEnvelope = {
    formatVersion: CACHE_FORMAT_VERSION,
    fingerprint,
    entries: filterRetainedRawEntries(entries),
  };

  try {
    ensurePrivateDir(join(getParseCacheDir(), "desktop-entries"));
    writePrivateFile(getRawEntriesCachePath(toolId), JSON.stringify(envelope));
  } catch {
    // Best-effort local analytics cache.
  }
}
