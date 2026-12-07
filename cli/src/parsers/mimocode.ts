import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { readSqliteRows } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "mimocode";
const TOOL_NAME = "MiMoCode";
const DEFAULT_DB_PATH = join(
  homedir(),
  ".local",
  "share",
  "mimocode",
  "mimocode.db",
);

const MESSAGES_QUERY = `SELECT
  COALESCE(m.id, json_extract(m.data, '$.id')) as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.modelID') as modelID,
  json_extract(m.data, '$.tokens.input') as inputTokens,
  json_extract(m.data, '$.tokens.output') as outputTokens,
  json_extract(m.data, '$.tokens.reasoning') as reasoningTokens,
  json_extract(m.data, '$.tokens.cache.read') as cacheReadTokens,
  json_extract(m.data, '$.tokens.cache.write') as cacheWriteTokens,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  s.directory as directory
  FROM message m
  LEFT JOIN session s ON m.session_id = s.id
  WHERE json_extract(m.data, '$.role') = 'assistant'
    AND json_extract(m.data, '$.tokens') IS NOT NULL`;

const MESSAGES_QUERY_NO_MESSAGE_ID = `SELECT
  json_extract(m.data, '$.id') as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.modelID') as modelID,
  json_extract(m.data, '$.tokens.input') as inputTokens,
  json_extract(m.data, '$.tokens.output') as outputTokens,
  json_extract(m.data, '$.tokens.reasoning') as reasoningTokens,
  json_extract(m.data, '$.tokens.cache.read') as cacheReadTokens,
  json_extract(m.data, '$.tokens.cache.write') as cacheWriteTokens,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  s.directory as directory
  FROM message m
  LEFT JOIN session s ON m.session_id = s.id
  WHERE json_extract(m.data, '$.role') = 'assistant'
    AND json_extract(m.data, '$.tokens') IS NOT NULL`;

const MESSAGES_QUERY_NO_SESSION = `SELECT
  COALESCE(m.id, json_extract(m.data, '$.id')) as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.modelID') as modelID,
  json_extract(m.data, '$.tokens.input') as inputTokens,
  json_extract(m.data, '$.tokens.output') as outputTokens,
  json_extract(m.data, '$.tokens.reasoning') as reasoningTokens,
  json_extract(m.data, '$.tokens.cache.read') as cacheReadTokens,
  json_extract(m.data, '$.tokens.cache.write') as cacheWriteTokens,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  NULL as directory
  FROM message m
  WHERE json_extract(m.data, '$.role') = 'assistant'
    AND json_extract(m.data, '$.tokens') IS NOT NULL`;

const LEGACY_MESSAGES_QUERY = `SELECT
  json_extract(m.data, '$.id') as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.modelID') as modelID,
  json_extract(m.data, '$.tokens.input') as inputTokens,
  json_extract(m.data, '$.tokens.output') as outputTokens,
  json_extract(m.data, '$.tokens.reasoning') as reasoningTokens,
  json_extract(m.data, '$.tokens.cache.read') as cacheReadTokens,
  json_extract(m.data, '$.tokens.cache.write') as cacheWriteTokens,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  NULL as directory
  FROM message m
  WHERE json_extract(m.data, '$.role') = 'assistant'
    AND json_extract(m.data, '$.tokens') IS NOT NULL`;

const MESSAGES_QUERIES = [
  MESSAGES_QUERY,
  MESSAGES_QUERY_NO_MESSAGE_ID,
  MESSAGES_QUERY_NO_SESSION,
  LEGACY_MESSAGES_QUERY,
] as const;

const SESSIONS_QUERY = `SELECT
  COALESCE(m.id, json_extract(m.data, '$.id')) as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.role') as role,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  s.directory as directory
  FROM message m
  LEFT JOIN session s ON m.session_id = s.id
  WHERE json_extract(m.data, '$.role') IN ('user', 'assistant')
  ORDER BY json_extract(m.data, '$.time.created')`;

const SESSIONS_QUERY_NO_MESSAGE_ID = `SELECT
  json_extract(m.data, '$.id') as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.role') as role,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  s.directory as directory
  FROM message m
  LEFT JOIN session s ON m.session_id = s.id
  WHERE json_extract(m.data, '$.role') IN ('user', 'assistant')
  ORDER BY json_extract(m.data, '$.time.created')`;

const SESSIONS_QUERY_NO_SESSION = `SELECT
  COALESCE(m.id, json_extract(m.data, '$.id')) as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.role') as role,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  NULL as directory
  FROM message m
  WHERE json_extract(m.data, '$.role') IN ('user', 'assistant')
  ORDER BY json_extract(m.data, '$.time.created')`;

const LEGACY_SESSIONS_QUERY = `SELECT
  json_extract(m.data, '$.id') as messageId,
  m.session_id as sessionId,
  json_extract(m.data, '$.role') as role,
  json_extract(m.data, '$.time.created') as timeCreated,
  json_extract(m.data, '$.time.completed') as timeCompleted,
  NULL as directory
  FROM message m
  WHERE json_extract(m.data, '$.role') IN ('user', 'assistant')
  ORDER BY json_extract(m.data, '$.time.created')`;

const SESSIONS_QUERIES = [
  SESSIONS_QUERY,
  SESSIONS_QUERY_NO_MESSAGE_ID,
  SESSIONS_QUERY_NO_SESSION,
  LEGACY_SESSIONS_QUERY,
] as const;

interface MimocodeMessageRow {
  messageId?: unknown;
  sessionId?: unknown;
  modelID?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
  timeCreated?: unknown;
  timeCompleted?: unknown;
  directory?: unknown;
}

interface MimocodeSessionRow {
  messageId?: unknown;
  sessionId?: unknown;
  role?: unknown;
  timeCreated?: unknown;
  timeCompleted?: unknown;
  directory?: unknown;
}

function getMimocodeDbPaths(): string[] {
  const paths = [
    process.env.TOKEN_ARENA_MIMOCODE_DB,
    DEFAULT_DB_PATH,
    process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "mimocode", "mimocode.db")
      : undefined,
    process.env.APPDATA
      ? join(process.env.APPDATA, "mimocode", "mimocode.db")
      : undefined,
  ].filter((value): value is string => Boolean(value));

  return Array.from(new Set(paths));
}

function toSafeNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
}

function getNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function seenMessage(
  seen: Set<string>,
  sessionId: string | undefined,
  messageId: string | undefined,
): boolean {
  if (!sessionId || !messageId) return false;
  const key = JSON.stringify([sessionId, messageId]);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

function extractProject(directory: unknown): string {
  if (typeof directory !== "string" || !directory) return "unknown";
  const parts = directory
    .replace(/[/\\]+$/, "")
    .split(/[/\\]/)
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "unknown";
}

function isMissingSchemaError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return (
    message.includes("no such table") || message.includes("no such column")
  );
}

async function queryWithSchemaFallback<TRow>(
  dbPath: string,
  queries: readonly string[],
): Promise<TRow[]> {
  let lastError: unknown;
  for (let i = 0; i < queries.length; i++) {
    try {
      return await readSqliteRows<TRow>(dbPath, queries[i]);
    } catch (error) {
      lastError = error;
      if (i < queries.length - 1 && isMissingSchemaError(error)) {
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function toTimestamp(value: unknown): Date | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    // MiMoCode stores timestamps in milliseconds
    const d = new Date(value > 1e12 ? value : value * 1000);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    if (Number.isFinite(n)) {
      if (n <= 0) return null;
      const d = new Date(n > 1e12 ? n : n * 1000);
      return Number.isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export class MimocodeParser implements IParser {
  readonly tool: ToolDefinition;

  constructor(
    private readonly resolveDbPaths: () => string[] = getMimocodeDbPaths,
  ) {
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: DEFAULT_DB_PATH,
    };
  }

  async parse(): Promise<ParseResult> {
    const allEntries: TokenUsageEntry[] = [];
    const allSessionEvents: SessionEvent[] = [];
    const seenMessageEntries = new Set<string>();
    const seenSessionMessages = new Set<string>();
    const projectBySession = new Map<string, string>();
    let incomplete = false;

    for (const dbPath of this.resolveDbPaths()) {
      if (!existsSync(dbPath)) continue;

      try {
        const { entries, sessionEvents } = await this.parseDb(
          dbPath,
          seenMessageEntries,
          seenSessionMessages,
          projectBySession,
        );
        allEntries.push(...entries);
        allSessionEvents.push(...sessionEvents);
      } catch (err) {
        incomplete = true;
        process.stderr.write(
          `warn: mimocode parse failed for ${dbPath} (${(err as Error).message})\n`,
        );
      }
    }

    return {
      buckets: aggregateToBuckets(allEntries),
      sessions: extractSessions(allSessionEvents, allEntries),
      ...(incomplete ? { incomplete: true } : {}),
    };
  }

  isInstalled(): boolean {
    return this.resolveDbPaths().some((p) => existsSync(p));
  }

  listCacheInputs(): ParseCacheInputs {
    return {
      sqliteDbs: this.resolveDbPaths().filter((p) => existsSync(p)),
    };
  }

  private async parseDb(
    dbPath: string,
    seenMessageEntries: Set<string>,
    seenSessionMessages: Set<string>,
    projectBySession: Map<string, string>,
  ): Promise<{ entries: TokenUsageEntry[]; sessionEvents: SessionEvent[] }> {
    const messageRows = await queryWithSchemaFallback<MimocodeMessageRow>(
      dbPath,
      MESSAGES_QUERIES,
    );
    const sessionRows = await queryWithSchemaFallback<MimocodeSessionRow>(
      dbPath,
      SESSIONS_QUERIES,
    );

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];

    // Parse token usage from assistant messages
    for (const row of messageRows) {
      const rawSessionId = getNonEmptyString(row.sessionId);
      const sessionId = rawSessionId ?? "unknown";
      const messageId = getNonEmptyString(row.messageId);
      const project = extractProject(row.directory);
      if (rawSessionId && project !== "unknown") {
        projectBySession.set(rawSessionId, project);
      }

      const timestamp =
        toTimestamp(row.timeCreated) ?? toTimestamp(row.timeCompleted);
      if (!timestamp) continue;

      const model = getNonEmptyString(row.modelID) ?? "unknown";

      const inputTokens = toSafeNumber(row.inputTokens);
      const outputTokens = toSafeNumber(row.outputTokens);
      const reasoningTokens = toSafeNumber(row.reasoningTokens);
      const cachedTokens = toSafeNumber(row.cacheReadTokens);
      const cacheCreationTokens = toSafeNumber(row.cacheWriteTokens);

      if (
        inputTokens +
          outputTokens +
          reasoningTokens +
          cachedTokens +
          cacheCreationTokens ===
        0
      ) {
        continue;
      }

      if (seenMessage(seenMessageEntries, rawSessionId, messageId)) {
        continue;
      }

      entries.push({
        sessionId,
        source: TOOL_ID,
        model,
        project,
        timestamp,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedTokens,
        cacheCreationTokens,
      });
    }

    // Parse session events for session extraction
    for (const row of sessionRows) {
      const timestamp =
        toTimestamp(row.timeCreated) ?? toTimestamp(row.timeCompleted);
      const rawSessionId = getNonEmptyString(row.sessionId);
      const sessionId = rawSessionId ?? "unknown";
      const messageId = getNonEmptyString(row.messageId);
      const role = typeof row.role === "string" ? row.role : "unknown";

      if (!timestamp) continue;
      if (role !== "user" && role !== "assistant") continue;
      if (seenMessage(seenSessionMessages, rawSessionId, messageId)) {
        continue;
      }

      const rowProject = extractProject(row.directory);
      const project =
        rowProject !== "unknown"
          ? rowProject
          : (projectBySession.get(sessionId) ?? "unknown");

      sessionEvents.push({
        sessionId,
        source: TOOL_ID,
        project,
        timestamp,
        role: role === "user" ? "user" : "assistant",
      });
    }

    return { entries, sessionEvents };
  }
}

registerParser(new MimocodeParser());
