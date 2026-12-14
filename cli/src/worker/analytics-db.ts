import { createHash, type Hash } from "node:crypto";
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

function updateHashText(hash: Hash, value: string): void {
  hash.update(`${value.length}:${value}\u0000`);
}

function updateHashNullableText(hash: Hash, value: string | null): void {
  if (value === null) {
    hash.update("-\u0000");
  } else {
    hash.update(`+${value.length}:${value}\u0000`);
  }
}

function updateHashNumber(hash: Hash, value: number | null): void {
  hash.update(value === null ? "-\u0000" : `${value}\u0000`);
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

  const normalizedBuckets: Array<{
    source: string;
    model: string;
    project: string;
    bucketMs: number;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    cacheCreationTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  }> = [];
  for (const bucket of input.buckets) {
    const bucketMs = Date.parse(bucket.bucketStart);
    if (!Number.isFinite(bucketMs)) continue;
    normalizedBuckets.push({
      source: bucket.source,
      model: bucket.model || "unknown",
      project: bucket.project || "unknown",
      bucketMs,
      inputTokens: bucket.inputTokens || 0,
      outputTokens: bucket.outputTokens || 0,
      cachedTokens: bucket.cachedTokens || 0,
      cacheCreationTokens: bucket.cacheCreationTokens || 0,
      reasoningTokens: bucket.reasoningTokens || 0,
      totalTokens: bucket.totalTokens || 0,
    });
  }

  const normalizedSessions: Array<{
    source: string;
    project: string;
    sessionHash: string;
    rawSessionId: string | null;
    firstMs: number;
    lastMs: number;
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
    modelUsagesJson: string;
  }> = [];
  for (const session of input.sessions) {
    const firstMs = Date.parse(session.firstMessageAt);
    const lastMs = Date.parse(session.lastMessageAt);
    if (!Number.isFinite(lastMs)) continue;
    const rawSessionId =
      rawSessionIdBySourceAndHash.get(
        `${session.source}\u0000${session.sessionHash}`,
      ) ?? null;
    normalizedSessions.push({
      source: session.source,
      project: session.project || "unknown",
      sessionHash: session.sessionHash,
      rawSessionId,
      firstMs: Number.isFinite(firstMs) ? firstMs : lastMs,
      lastMs,
      durationSeconds: session.durationSeconds || 0,
      activeSeconds: session.activeSeconds || 0,
      messageCount: session.messageCount || 0,
      userMessageCount: session.userMessageCount || 0,
      inputTokens: session.inputTokens || 0,
      outputTokens: session.outputTokens || 0,
      cachedTokens: session.cachedTokens || 0,
      cacheCreationTokens: session.cacheCreationTokens || 0,
      reasoningTokens: session.reasoningTokens || 0,
      totalTokens: session.totalTokens || 0,
      primaryModel: session.primaryModel || "unknown",
      modelUsagesJson: JSON.stringify(session.modelUsages ?? []),
    });
  }

  const contentHash = createHash("sha256");
  updateHashText(contentHash, ANALYTICS_SCHEMA_VERSION);
  updateHashText(contentHash, "buckets");
  updateHashNumber(contentHash, normalizedBuckets.length);
  for (const row of normalizedBuckets) {
    updateHashText(contentHash, row.source);
    updateHashText(contentHash, row.model);
    updateHashText(contentHash, row.project);
    updateHashNumber(contentHash, row.bucketMs);
    updateHashNumber(contentHash, row.inputTokens);
    updateHashNumber(contentHash, row.outputTokens);
    updateHashNumber(contentHash, row.cachedTokens);
    updateHashNumber(contentHash, row.cacheCreationTokens);
    updateHashNumber(contentHash, row.reasoningTokens);
    updateHashNumber(contentHash, row.totalTokens);
  }
  updateHashText(contentHash, "requests");
  updateHashNumber(contentHash, cappedEntries.length);
  for (const entry of cappedEntries) {
    updateHashNumber(contentHash, entry.ts);
    updateHashText(contentHash, entry.source);
    updateHashText(contentHash, entry.model || "unknown");
    updateHashText(contentHash, entry.project || "unknown");
    updateHashNullableText(contentHash, entry.sessionId ?? null);
    updateHashNumber(contentHash, entry.inputTokens || 0);
    updateHashNumber(contentHash, entry.outputTokens || 0);
    updateHashNumber(contentHash, entry.cachedTokens || 0);
    updateHashNumber(contentHash, entry.cacheCreationTokens || 0);
    updateHashNumber(contentHash, entry.reasoningTokens || 0);
    updateHashNumber(contentHash, entry.totalTokens || 0);
    updateHashNumber(contentHash, entry.durationMs ?? null);
    updateHashNumber(contentHash, entry.ttftMs ?? null);
    updateHashNumber(contentHash, entry.timingEstimated ? 1 : 0);
  }
  updateHashText(contentHash, "sessions");
  updateHashNumber(contentHash, normalizedSessions.length);
  for (const row of normalizedSessions) {
    updateHashText(contentHash, row.source);
    updateHashText(contentHash, row.project);
    updateHashText(contentHash, row.sessionHash);
    updateHashNullableText(contentHash, row.rawSessionId);
    updateHashNumber(contentHash, row.firstMs);
    updateHashNumber(contentHash, row.lastMs);
    updateHashNumber(contentHash, row.durationSeconds);
    updateHashNumber(contentHash, row.activeSeconds);
    updateHashNumber(contentHash, row.messageCount);
    updateHashNumber(contentHash, row.userMessageCount);
    updateHashNumber(contentHash, row.inputTokens);
    updateHashNumber(contentHash, row.outputTokens);
    updateHashNumber(contentHash, row.cachedTokens);
    updateHashNumber(contentHash, row.cacheCreationTokens);
    updateHashNumber(contentHash, row.reasoningTokens);
    updateHashNumber(contentHash, row.totalTokens);
    updateHashText(contentHash, row.primaryModel);
    updateHashText(contentHash, row.modelUsagesJson);
  }
  const contentSignature = contentHash.digest("hex");

  const toolsHash = createHash("sha256");
  updateHashNumber(toolsHash, toolRows.length);
  for (const row of toolRows) {
    updateHashText(toolsHash, row.id);
    updateHashText(toolsHash, row.name);
    updateHashNumber(toolsHash, row.detected);
    updateHashNumber(toolsHash, row.buckets);
    updateHashNumber(toolsHash, row.sessions);
    updateHashNumber(toolsHash, row.requests);
    updateHashNumber(toolsHash, row.totalTokens);
    updateHashNumber(toolsHash, row.cached);
    updateHashNumber(toolsHash, row.failed);
  }
  const toolsSignature = toolsHash.digest("hex");

  const sqlite = await withSuppressedSqliteWarning(() => import("node:sqlite"));
  const db = new sqlite.DatabaseSync(dbPath);
  let inTx = false;

  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");

    db.exec("BEGIN IMMEDIATE;");
    inTx = true;

    const existingMeta = new Map<string, string>();
    try {
      const rows = db.prepare("SELECT key, value FROM meta").all() as Array<{
        key?: unknown;
        value?: unknown;
      }>;
      for (const row of rows) {
        if (typeof row.key === "string" && typeof row.value === "string") {
          existingMeta.set(row.key, row.value);
        }
      }
    } catch {
      // Fresh database has no meta table yet.
    }

    const existingSchemaVersion = existingMeta.get("schema_version") ?? null;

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

    let canReuseDataTables = false;
    let canReuseToolsTable = false;
    if (existingSchemaVersion === ANALYTICS_SCHEMA_VERSION) {
      const counts = db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM buckets) AS buckets_count,
            (SELECT COUNT(*) FROM requests) AS requests_count,
            (SELECT COUNT(*) FROM sessions) AS sessions_count,
            (SELECT COUNT(*) FROM tools) AS tools_count`,
        )
        .get() as
        | {
            buckets_count?: number;
            requests_count?: number;
            sessions_count?: number;
            tools_count?: number;
          }
        | undefined;
      canReuseDataTables =
        existingMeta.get("content_signature") === contentSignature &&
        counts?.buckets_count === normalizedBuckets.length &&
        counts?.requests_count === cappedEntries.length &&
        counts?.sessions_count === normalizedSessions.length;
      canReuseToolsTable =
        canReuseDataTables &&
        existingMeta.get("tools_signature") === toolsSignature &&
        counts?.tools_count === toolRows.length;
    }

    db.exec("DELETE FROM meta;");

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
      ["content_signature", contentSignature],
      ["tools_signature", toolsSignature],
    ];
    for (const [key, value] of metaPairs) {
      insertMeta.run(key, value);
    }

    if (!canReuseToolsTable) {
      db.exec("DELETE FROM tools;");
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
    }

    if (!canReuseDataTables) {
      db.exec("DELETE FROM buckets;");
      db.exec("DELETE FROM requests;");
      db.exec("DELETE FROM sessions;");

      const insertBucket = db.prepare(
        `INSERT INTO buckets (
          source, model, project, bucket_start_ms,
          input_tokens, output_tokens, cached_tokens, cache_creation_tokens,
          reasoning_tokens, total_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const row of normalizedBuckets) {
        insertBucket.run(
          row.source,
          row.model,
          row.project,
          row.bucketMs,
          row.inputTokens,
          row.outputTokens,
          row.cachedTokens,
          row.cacheCreationTokens,
          row.reasoningTokens,
          row.totalTokens,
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
      for (const row of normalizedSessions) {
        insertSession.run(
          row.source,
          row.project,
          row.sessionHash,
          row.rawSessionId,
          row.firstMs,
          row.lastMs,
          row.durationSeconds,
          row.activeSeconds,
          row.messageCount,
          row.userMessageCount,
          row.inputTokens,
          row.outputTokens,
          row.cachedTokens,
          row.cacheCreationTokens,
          row.reasoningTokens,
          row.totalTokens,
          row.primaryModel,
          row.modelUsagesJson,
        );
      }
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
