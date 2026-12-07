import { createHash } from "node:crypto";
import { join } from "node:path";
import type { SessionMetadata, TokenBucket } from "../domain/types";
import { restrictToOwner } from "../infrastructure/fs/private-files";
import { ensureAppDirs, getStateDir } from "../infrastructure/runtime/paths";
import { withSuppressedSqliteWarning } from "../infrastructure/sqlite";
import type { ToolDefinition } from "../parsers/types";
import {
  type CachedRequestEntry,
  filterRetainedRawEntries,
  RAW_ENTRY_RETENTION_DAYS,
} from "../services/parse-cache";
import type { ParserResult } from "../services/parser-service";

export const ANALYTICS_SCHEMA_VERSION = "2";
export const MAX_ANALYTICS_REQUEST_ROWS = 100_000;

export interface DesktopAnalyticsWriteInput {
  buckets: TokenBucket[];
  sessions: SessionMetadata[];
  entries: CachedRequestEntry[];
  tools: ToolDefinition[];
  detectedToolIds: string[];
  parserResults: ParserResult[];
  failedSources: string[];
  dbPath?: string;
  now?: Date;
}

export interface DesktopAnalyticsWriteSummary {
  generatedAt: string;
  todayTokens: number;
  totalTokens: number;
  totalRequests: number;
  detectedToolsCount: number;
  totalToolsCount: number;
  failedSources: string[];
  dbPath: string;
}

export function getAnalyticsDbPath(): string {
  return join(getStateDir(), "desktop-analytics.sqlite");
}

function createSchemaSql(): string {
  return `
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tools (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      detected INTEGER NOT NULL,
      buckets INTEGER NOT NULL,
      sessions INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      cached INTEGER NOT NULL,
      failed INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS buckets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      model TEXT NOT NULL,
      project TEXT NOT NULL,
      bucket_start_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_buckets_ts ON buckets (bucket_start_ms);
    CREATE INDEX IF NOT EXISTS idx_buckets_source_ts ON buckets (source, bucket_start_ms);
    CREATE INDEX IF NOT EXISTS idx_buckets_model_ts ON buckets (model, bucket_start_ms);
    CREATE INDEX IF NOT EXISTS idx_buckets_project_ts ON buckets (project, bucket_start_ms);

    CREATE TABLE IF NOT EXISTS requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts_ms INTEGER NOT NULL,
      source TEXT NOT NULL,
      model TEXT NOT NULL,
      project TEXT NOT NULL,
      session_id TEXT,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      duration_ms INTEGER,
      ttft_ms INTEGER,
      timing_estimated INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests (ts_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_source_ts ON requests (source, ts_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_model_ts ON requests (model, ts_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_project_ts ON requests (project, ts_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_requests_session_ts ON requests (session_id, ts_ms DESC);

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      project TEXT NOT NULL,
      session_hash TEXT NOT NULL,
      session_id TEXT,
      first_message_ms INTEGER NOT NULL,
      last_message_ms INTEGER NOT NULL,
      duration_seconds INTEGER NOT NULL,
      active_seconds INTEGER NOT NULL,
      message_count INTEGER NOT NULL,
      user_message_count INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cache_creation_tokens INTEGER NOT NULL,
      reasoning_tokens INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      primary_model TEXT NOT NULL,
      model_usages_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_last_ms ON sessions (last_message_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_source_ms ON sessions (source, last_message_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_project_ms ON sessions (project, last_message_ms DESC);
  `;
}

function hashSessionId(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

export async function writeDesktopAnalyticsDb(
  input: DesktopAnalyticsWriteInput,
): Promise<DesktopAnalyticsWriteSummary> {
  const now = input.now ?? new Date();
  const generatedAt = now.toISOString();
  const dbPath = input.dbPath ?? getAnalyticsDbPath();
  if (!input.dbPath) {
    ensureAppDirs();
  }

  const retainedEntries = filterRetainedRawEntries(
    input.entries,
    now.getTime(),
  ).sort((a, b) => b.ts - a.ts);
  const cappedEntries =
    retainedEntries.length > MAX_ANALYTICS_REQUEST_ROWS
      ? retainedEntries.slice(0, MAX_ANALYTICS_REQUEST_ROWS)
      : retainedEntries;

  const todayStartMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();
  const todayEndMs = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
  ).getTime();

  let todayTokens = 0;
  let totalTokens = 0;
  const tokensByTool = new Map<string, number>();
  const bucketsByTool = new Map<string, number>();
  const sessionsByTool = new Map<string, number>();
  const requestsByTool = new Map<string, number>();
  const rawSessionIdBySourceAndHash = new Map<string, string>();

  for (const entry of input.entries) {
    if (!entry.sessionId) continue;
    const key = `${entry.source}\u0000${hashSessionId(entry.sessionId)}`;
    if (!rawSessionIdBySourceAndHash.has(key)) {
      rawSessionIdBySourceAndHash.set(key, entry.sessionId);
    }
  }

  for (const bucket of input.buckets) {
    const tokens = bucket.totalTokens || 0;
    totalTokens += tokens;
    const ms = Date.parse(bucket.bucketStart);
    if (Number.isFinite(ms) && ms >= todayStartMs && ms < todayEndMs) {
      todayTokens += tokens;
    }
    tokensByTool.set(
      bucket.source,
      (tokensByTool.get(bucket.source) ?? 0) + tokens,
    );
    bucketsByTool.set(
      bucket.source,
      (bucketsByTool.get(bucket.source) ?? 0) + 1,
    );
  }

  for (const session of input.sessions) {
    sessionsByTool.set(
      session.source,
      (sessionsByTool.get(session.source) ?? 0) + 1,
    );
  }

  for (const entry of cappedEntries) {
    requestsByTool.set(
      entry.source,
      (requestsByTool.get(entry.source) ?? 0) + 1,
    );
  }

  const detectedSet = new Set(input.detectedToolIds);
  const failedSet = new Set(input.failedSources);
  const parserResultMap = new Map(
    input.parserResults.map((item) => [item.source, item]),
  );

  let detectedToolsCount = 0;
  const toolRows = input.tools.map((tool) => {
    const parsed = parserResultMap.get(tool.id);
    const toolTokens = tokensByTool.get(tool.id) ?? 0;
    const buckets = parsed?.buckets ?? bucketsByTool.get(tool.id) ?? 0;
    const sessions = parsed?.sessions ?? sessionsByTool.get(tool.id) ?? 0;
    const requests = requestsByTool.get(tool.id) ?? 0;
    const detected =
      detectedSet.has(tool.id) ||
      buckets > 0 ||
      sessions > 0 ||
      requests > 0 ||
      toolTokens > 0;
    if (detected) {
      detectedToolsCount += 1;
    }
    return {
      id: tool.id,
      name: tool.name,
      detected: detected ? 1 : 0,
      buckets,
      sessions,
      requests,
      totalTokens: toolTokens,
      cached: parsed?.cached ? 1 : 0,
      failed: failedSet.has(tool.id) ? 1 : 0,
    };
  });

  const sqlite = await withSuppressedSqliteWarning(() => import("node:sqlite"));
  const db = new sqlite.DatabaseSync(dbPath);
  let inTx = false;

  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");

    db.exec("BEGIN IMMEDIATE;");
    inTx = true;

    let existingSchemaVersion: string | null = null;
    try {
      const row = db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value?: unknown } | undefined;
      if (typeof row?.value === "string") {
        existingSchemaVersion = row.value;
      }
    } catch {
      // Fresh database has no meta table yet.
    }

    if (existingSchemaVersion !== ANALYTICS_SCHEMA_VERSION) {
      db.exec(`
        DROP TABLE IF EXISTS meta;
        DROP TABLE IF EXISTS tools;
        DROP TABLE IF EXISTS buckets;
        DROP TABLE IF EXISTS requests;
        DROP TABLE IF EXISTS sessions;
      `);
    }

    db.exec(createSchemaSql());

    db.exec("DELETE FROM meta;");
    db.exec("DELETE FROM tools;");
    db.exec("DELETE FROM buckets;");
    db.exec("DELETE FROM requests;");
    db.exec("DELETE FROM sessions;");

    const insertMeta = db.prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?)",
    );
    const metaPairs: Array<[string, string]> = [
      ["schema_version", ANALYTICS_SCHEMA_VERSION],
      ["generated_at", generatedAt],
      ["today_tokens", String(todayTokens)],
      ["total_tokens", String(totalTokens)],
      ["total_requests", String(cappedEntries.length)],
      ["raw_retention_days", String(RAW_ENTRY_RETENTION_DAYS)],
      ["detected_tools_count", String(detectedToolsCount)],
      ["total_tools_count", String(input.tools.length)],
    ];
    for (const [key, value] of metaPairs) {
      insertMeta.run(key, value);
    }

    const insertTool = db.prepare(
      `INSERT INTO tools (
        id, name, detected, buckets, sessions, requests, total_tokens, cached, failed
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const row of toolRows) {
      insertTool.run(
        row.id,
        row.name,
        row.detected,
        row.buckets,
        row.sessions,
        row.requests,
        row.totalTokens,
        row.cached,
        row.failed,
      );
    }

    const insertBucket = db.prepare(
      `INSERT INTO buckets (
        source, model, project, bucket_start_ms,
        input_tokens, output_tokens, cached_tokens, cache_creation_tokens,
        reasoning_tokens, total_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const bucket of input.buckets) {
      const bucketMs = Date.parse(bucket.bucketStart);
      if (!Number.isFinite(bucketMs)) continue;
      insertBucket.run(
        bucket.source,
        bucket.model || "unknown",
        bucket.project || "unknown",
        bucketMs,
        bucket.inputTokens || 0,
        bucket.outputTokens || 0,
        bucket.cachedTokens || 0,
        bucket.cacheCreationTokens || 0,
        bucket.reasoningTokens || 0,
        bucket.totalTokens || 0,
      );
    }

    const insertRequest = db.prepare(
      `INSERT INTO requests (
        ts_ms, source, model, project, session_id,
        input_tokens, output_tokens, cached_tokens, cache_creation_tokens,
        reasoning_tokens, total_tokens,
        duration_ms, ttft_ms, timing_estimated
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const entry of cappedEntries) {
      insertRequest.run(
        entry.ts,
        entry.source,
        entry.model || "unknown",
        entry.project || "unknown",
        entry.sessionId ?? null,
        entry.inputTokens || 0,
        entry.outputTokens || 0,
        entry.cachedTokens || 0,
        entry.cacheCreationTokens || 0,
        entry.reasoningTokens || 0,
        entry.totalTokens || 0,
        entry.durationMs ?? null,
        entry.ttftMs ?? null,
        entry.timingEstimated ? 1 : 0,
      );
    }

    const insertSession = db.prepare(
      `INSERT INTO sessions (
        source, project, session_hash, session_id, first_message_ms, last_message_ms,
        duration_seconds, active_seconds, message_count, user_message_count,
        input_tokens, output_tokens, cached_tokens, cache_creation_tokens,
        reasoning_tokens, total_tokens, primary_model, model_usages_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const session of input.sessions) {
      const firstMs = Date.parse(session.firstMessageAt);
      const lastMs = Date.parse(session.lastMessageAt);
      if (!Number.isFinite(lastMs)) continue;
      const rawSessionId =
        rawSessionIdBySourceAndHash.get(
          `${session.source}\u0000${session.sessionHash}`,
        ) ?? null;
      insertSession.run(
        session.source,
        session.project || "unknown",
        session.sessionHash,
        rawSessionId,
        Number.isFinite(firstMs) ? firstMs : lastMs,
        lastMs,
        session.durationSeconds || 0,
        session.activeSeconds || 0,
        session.messageCount || 0,
        session.userMessageCount || 0,
        session.inputTokens || 0,
        session.outputTokens || 0,
        session.cachedTokens || 0,
        session.cacheCreationTokens || 0,
        session.reasoningTokens || 0,
        session.totalTokens || 0,
        session.primaryModel || "unknown",
        JSON.stringify(session.modelUsages ?? []),
      );
    }

    db.exec("COMMIT;");
    inTx = false;
  } catch (err) {
    if (inTx) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure after error.
      }
    }
    throw err;
  } finally {
    db.close();
    restrictToOwner(dbPath);
    restrictToOwner(`${dbPath}-wal`);
    restrictToOwner(`${dbPath}-shm`);
  }

  return {
    generatedAt,
    todayTokens,
    totalTokens,
    totalRequests: cappedEntries.length,
    detectedToolsCount,
    totalToolsCount: input.tools.length,
    failedSources: input.failedSources,
    dbPath,
  };
}
