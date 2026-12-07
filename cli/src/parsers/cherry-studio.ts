import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import { normalizeTiming } from "./shared/antigravity-meta";
import {
  parseOptionalTokenCount,
  safeTimestamp,
  safeTokenCount,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "cherry-studio";
const TOOL_NAME = "Cherry Studio";
const DB_RELATIVE = join("Data", "cherrystudio.sqlite");

// `message_id` resolves to a chat message whose `topic_id` is the conversation
// Cherry Studio shows in its sidebar, so the join recovers the session id.
// Agent-session records point elsewhere and come back with a null topic.
const USAGE_QUERY = `SELECT
  u.model_id as modelId,
  u.no_cache_tokens as noCacheTokens,
  u.input_tokens as inputTokens,
  u.output_tokens as outputTokens,
  u.reasoning_tokens as reasoningTokens,
  u.cache_read_tokens as cacheReadTokens,
  u.cache_write_tokens as cacheWriteTokens,
  u.created_at as createdAt,
  u.source_name as sourceName,
  u.time_completion_ms as durationMs,
  u.time_first_token_ms as ttftMs,
  m.topic_id as sessionId
  FROM ai_usage_record u
  LEFT JOIN message m ON m.id = u.message_id`;

const LEGACY_USAGE_QUERY = `SELECT
  u.model_id as modelId,
  u.no_cache_tokens as noCacheTokens,
  u.input_tokens as inputTokens,
  u.output_tokens as outputTokens,
  u.reasoning_tokens as reasoningTokens,
  u.cache_read_tokens as cacheReadTokens,
  u.cache_write_tokens as cacheWriteTokens,
  u.created_at as createdAt,
  m.topic_id as sessionId
  FROM ai_usage_record u
  LEFT JOIN message m ON m.id = u.message_id`;

const USAGE_QUERY_NO_MESSAGE_JOIN = `SELECT
  model_id as modelId,
  no_cache_tokens as noCacheTokens,
  input_tokens as inputTokens,
  output_tokens as outputTokens,
  reasoning_tokens as reasoningTokens,
  cache_read_tokens as cacheReadTokens,
  cache_write_tokens as cacheWriteTokens,
  created_at as createdAt,
  source_name as sourceName,
  time_completion_ms as durationMs,
  time_first_token_ms as ttftMs,
  NULL as sessionId
  FROM ai_usage_record`;

const LEGACY_USAGE_QUERY_NO_MESSAGE_JOIN = `SELECT
  model_id as modelId,
  no_cache_tokens as noCacheTokens,
  input_tokens as inputTokens,
  output_tokens as outputTokens,
  reasoning_tokens as reasoningTokens,
  cache_read_tokens as cacheReadTokens,
  cache_write_tokens as cacheWriteTokens,
  created_at as createdAt,
  NULL as sessionId
  FROM ai_usage_record`;

// Every topic also holds a `root` node that is not a real turn, so the role
// filter keeps session timing limited to actual prompts and replies.
const MESSAGES_QUERY = `SELECT
  topic_id as sessionId,
  role,
  created_at as createdAt
  FROM message
  WHERE role IN ('user', 'assistant')
    AND deleted_at IS NULL
  ORDER BY created_at`;

interface CherryStudioUsageRow {
  modelId?: unknown;
  noCacheTokens?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  cacheReadTokens?: unknown;
  cacheWriteTokens?: unknown;
  createdAt?: unknown;
  sourceName?: unknown;
  durationMs?: unknown;
  ttftMs?: unknown;
  sessionId?: unknown;
}

interface CherryStudioMessageRow {
  sessionId?: unknown;
  role?: unknown;
  createdAt?: unknown;
}

export interface CherryStudioParserOptions {
  dbPath?: string;
  queryRows?: SqliteQueryRows;
}

function getDefaultUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "CherryStudio");
  }
  if (process.platform === "win32") {
    const appData =
      env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "CherryStudio");
  }

  const xdgConfigHome =
    env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(xdgConfigHome, "CherryStudio");
}

export function getCherryStudioDbPaths(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const paths: string[] = [];

  // The app lets users relocate their data directory, so accept either the
  // sqlite file itself or the directory that contains `Data/`.
  const explicit = env.TOKEN_ARENA_CHERRY_STUDIO_DB?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    paths.push(
      /\.sqlite$/i.test(resolved) ? resolved : join(resolved, DB_RELATIVE),
    );
  }

  paths.push(join(getDefaultUserDataDir(env), DB_RELATIVE));

  return Array.from(new Set(paths));
}

function resolveCherryStudioDbPath(): string {
  const candidates = getCherryStudioDbPaths();
  return candidates.find((candidate) => existsSync(candidate)) ?? "";
}

function createToolDefinition(dbPath: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir: dbPath ? dirname(dbPath) : join(getDefaultUserDataDir(), "Data"),
  };
}

function toSafeCount(value: unknown): number {
  return safeTokenCount(value);
}

/**
 * Same as `toSafeCount` but keeps null distinguishable from zero: rows migrated
 * from Cherry Studio v1 leave the cache breakdown empty, and that has to fall
 * back to arithmetic instead of being read as "no cached tokens".
 */
function toOptionalCount(value: unknown): number | null {
  return parseOptionalTokenCount(value);
}

function parseEpochMillis(value: unknown): Date | null {
  return safeTimestamp(value);
}

function getNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isNoSuchColumnError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return message.includes("no such column");
}

function isMissingMessageTableError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return (
    (message.includes("no such table") && message.includes("message")) ||
    message.includes("message table missing")
  );
}

function isMissingMessageSchemaError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return (
    message.includes("no such table") ||
    message.includes("no such column") ||
    message.includes("table missing")
  );
}

async function queryUsageWithFallback(
  run: <TRow>(sql: string) => Promise<TRow[]> | TRow[],
): Promise<CherryStudioUsageRow[]> {
  try {
    return await run<CherryStudioUsageRow>(USAGE_QUERY);
  } catch (error) {
    if (isMissingMessageTableError(error)) {
      try {
        return await run<CherryStudioUsageRow>(USAGE_QUERY_NO_MESSAGE_JOIN);
      } catch (innerError) {
        if (isNoSuchColumnError(innerError)) {
          return await run<CherryStudioUsageRow>(
            LEGACY_USAGE_QUERY_NO_MESSAGE_JOIN,
          );
        }
        throw innerError;
      }
    }
    if (isNoSuchColumnError(error)) {
      try {
        return await run<CherryStudioUsageRow>(LEGACY_USAGE_QUERY);
      } catch (innerError) {
        if (isMissingMessageTableError(innerError)) {
          return await run<CherryStudioUsageRow>(
            LEGACY_USAGE_QUERY_NO_MESSAGE_JOIN,
          );
        }
        throw innerError;
      }
    }
    throw error;
  }
}

export class CherryStudioParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly explicitDbPath?: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: CherryStudioParserOptions = {}) {
    this.explicitDbPath = options.dbPath;
    this.customQueryRows = options.queryRows;
    this.tool = createToolDefinition(options.dbPath ?? "");
  }

  private resolveDbPath(): string {
    return this.explicitDbPath || resolveCherryStudioDbPath();
  }

  private async runQueries(
    dbPath: string,
    processUsage: (rows: CherryStudioUsageRow[]) => boolean,
  ): Promise<{
    messageRows: CherryStudioMessageRow[] | null;
    messagesQueryFailed: boolean;
  }> {
    if (this.customQueryRows) {
      const customQuery = this.customQueryRows;
      const usageRows = await queryUsageWithFallback(<TRow>(sql: string) =>
        customQuery<TRow>(dbPath, sql),
      );
      if (!processUsage(usageRows)) {
        return { messageRows: null, messagesQueryFailed: false };
      }
      try {
        const messageRows = await customQuery<CherryStudioMessageRow>(
          dbPath,
          MESSAGES_QUERY,
        );
        return { messageRows, messagesQueryFailed: false };
      } catch (err) {
        return {
          messageRows: null,
          messagesQueryFailed: !isMissingMessageSchemaError(err),
        };
      }
    }

    return withSqliteReadonlySession(dbPath, async (session) => {
      const usageRows = await queryUsageWithFallback(<TRow>(sql: string) =>
        session.query<TRow>(sql),
      );
      if (!processUsage(usageRows)) {
        return { messageRows: null, messagesQueryFailed: false };
      }
      try {
        const messageRows =
          session.query<CherryStudioMessageRow>(MESSAGES_QUERY);
        return { messageRows, messagesQueryFailed: false };
      } catch (err) {
        return {
          messageRows: null,
          messagesQueryFailed: !isMissingMessageSchemaError(err),
        };
      }
    });
  }

  async parse(): Promise<ParseResult> {
    const dbPath = this.resolveDbPath();
    if (!dbPath || !existsSync(dbPath)) {
      return { buckets: [], sessions: [] };
    }

    const entries: TokenUsageEntry[] = [];
    const usageSessionIds = new Set<string>();
    const projectBySession = new Map<string, string>();

    const { messageRows, messagesQueryFailed } = await this.runQueries(
      dbPath,
      (usageRows) => {
        for (const row of usageRows) {
          const timestamp = parseEpochMillis(row.createdAt);
          if (!timestamp) continue;

          const cachedTokens = toSafeCount(row.cacheReadTokens);
          const cacheCreationTokens = toSafeCount(row.cacheWriteTokens);
          // 原始输入包含缓存读写，优先采用无缓存明细，否则扣除两类缓存。
          const noCacheTokens = toOptionalCount(row.noCacheTokens);
          const inputTokens =
            noCacheTokens ??
            Math.max(
              0,
              toSafeCount(row.inputTokens) - cachedTokens - cacheCreationTokens,
            );
          // Reasoning is reported as a subset of output.
          const reasoningTokens = toSafeCount(row.reasoningTokens);
          const outputTokens = Math.max(
            0,
            toSafeCount(row.outputTokens) - reasoningTokens,
          );

          // Cancelled and failed requests are recorded with every count empty.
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

          const sessionId = getNonEmptyString(row.sessionId) ?? undefined;
          const project =
            getNonEmptyString(row.sourceName)?.trim() || "unknown";
          const timing = normalizeTiming(
            toOptionalCount(row.durationMs),
            toOptionalCount(row.ttftMs),
            false,
          );
          entries.push({
            // Rows the topic join could not resolve still count toward buckets,
            // they just cannot take part in session timing.
            sessionId,
            source: TOOL_ID,
            model: getNonEmptyString(row.modelId) ?? "unknown",
            project,
            timestamp,
            inputTokens,
            outputTokens,
            reasoningTokens,
            cachedTokens,
            cacheCreationTokens,
            ...(timing.durationMs !== undefined
              ? { durationMs: timing.durationMs }
              : {}),
            ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
          });
          if (sessionId) {
            usageSessionIds.add(sessionId);
            if (project !== "unknown" && !projectBySession.has(sessionId)) {
              projectBySession.set(sessionId, project);
            }
          }
        }

        return usageSessionIds.size > 0;
      },
    );

    if (!messageRows) {
      return {
        buckets: aggregateToBuckets(entries),
        sessions: [],
        ...(messagesQueryFailed ? { partial: true } : {}),
      };
    }

    const sessionEvents: SessionEvent[] = [];
    for (const row of messageRows) {
      const sessionId = getNonEmptyString(row.sessionId);
      // Topics without any non-zero usage (failed/cancelled/unmetered chats)
      // must not create empty 0-token sessions.
      if (!sessionId || !usageSessionIds.has(sessionId)) continue;

      const role =
        row.role === "user" || row.role === "assistant" ? row.role : null;
      if (!role) continue;

      const timestamp = parseEpochMillis(row.createdAt);
      if (!timestamp) continue;

      sessionEvents.push({
        sessionId,
        source: TOOL_ID,
        project: projectBySession.get(sessionId) ?? "unknown",
        timestamp,
        role,
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }

  isInstalled(): boolean {
    const dbPath = this.resolveDbPath();
    return Boolean(dbPath) && existsSync(dbPath);
  }

  listCacheInputs(): ParseCacheInputs {
    const dbPath = this.resolveDbPath();
    return { sqliteDbs: dbPath && existsSync(dbPath) ? [dbPath] : [] };
  }
}

registerParser(new CherryStudioParser());
