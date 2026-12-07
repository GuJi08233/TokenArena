import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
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
import { safeTimestamp, safeTokenCount } from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "hermes";
const TOOL_NAME = "Hermes Agent";
const DEFAULT_DB_PATH = join(homedir(), ".hermes", "state.db");

const SESSIONS_QUERY = `SELECT
  id,
  model,
  started_at as startedAt,
  input_tokens as inputTokens,
  output_tokens as outputTokens,
  cache_read_tokens as cacheReadTokens,
  reasoning_tokens as reasoningTokens
  FROM sessions
  WHERE input_tokens > 0
    OR output_tokens > 0
    OR cache_read_tokens > 0
    OR reasoning_tokens > 0`;

const MESSAGES_QUERY = `SELECT
  session_id as sessionId,
  role,
  timestamp
  FROM messages
  WHERE role IN ('user', 'assistant')
  ORDER BY timestamp`;

interface HermesSessionRow {
  id?: unknown;
  model?: unknown;
  startedAt?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
  reasoningTokens?: unknown;
}

interface HermesMessageRow {
  sessionId?: unknown;
  role?: unknown;
  timestamp?: unknown;
}

export interface HermesParserOptions {
  dbPath?: string;
  queryRows?: SqliteQueryRows;
}

function createToolDefinition(dbPath: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir: dirname(dbPath),
  };
}

function isMissingMessagesSchemaError(error: unknown): boolean {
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

export class HermesParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dbPath: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: HermesParserOptions = {}) {
    this.dbPath = options.dbPath || DEFAULT_DB_PATH;
    this.customQueryRows = options.queryRows;
    this.tool = createToolDefinition(this.dbPath);
  }

  private async loadRows(): Promise<{
    sessionRows: HermesSessionRow[];
    messageRows: HermesMessageRow[] | null;
    messagesQueryFailed: boolean;
  }> {
    const customQueryRows = this.customQueryRows;
    if (customQueryRows) {
      const sessionRows = await customQueryRows<HermesSessionRow>(
        this.dbPath,
        SESSIONS_QUERY,
      );
      try {
        const messageRows = await customQueryRows<HermesMessageRow>(
          this.dbPath,
          MESSAGES_QUERY,
        );
        return { sessionRows, messageRows, messagesQueryFailed: false };
      } catch (err) {
        return {
          sessionRows,
          messageRows: null,
          messagesQueryFailed: !isMissingMessagesSchemaError(err),
        };
      }
    }

    return withSqliteReadonlySession(this.dbPath, (session) => {
      const sessionRows = session.query<HermesSessionRow>(SESSIONS_QUERY);
      try {
        const messageRows = session.query<HermesMessageRow>(MESSAGES_QUERY);
        return { sessionRows, messageRows, messagesQueryFailed: false };
      } catch (err) {
        return {
          sessionRows,
          messageRows: null,
          messagesQueryFailed: !isMissingMessagesSchemaError(err),
        };
      }
    });
  }

  async parse(): Promise<ParseResult> {
    if (!existsSync(this.dbPath)) {
      return { buckets: [], sessions: [] };
    }

    const { sessionRows, messageRows, messagesQueryFailed } =
      await this.loadRows();

    const entries: TokenUsageEntry[] = [];
    for (const row of sessionRows) {
      const sessionId =
        typeof row.id === "string" && row.id.length > 0 ? row.id : null;
      if (!sessionId) continue;

      const timestamp = safeTimestamp(row.startedAt);
      if (!timestamp) continue;

      const inputTokens = safeTokenCount(row.inputTokens);
      const outputTokens = safeTokenCount(row.outputTokens);
      const cachedTokens = safeTokenCount(row.cacheReadTokens);
      const reasoningTokens = safeTokenCount(row.reasoningTokens);

      if (
        inputTokens === 0 &&
        outputTokens === 0 &&
        cachedTokens === 0 &&
        reasoningTokens === 0
      ) {
        continue;
      }

      entries.push({
        sessionId,
        source: TOOL_ID,
        model:
          typeof row.model === "string" && row.model.length > 0
            ? row.model
            : "unknown",
        project: "unknown",
        timestamp,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedTokens,
      });
    }

    if (!messageRows) {
      return {
        buckets: aggregateToBuckets(entries),
        sessions: [],
        ...(messagesQueryFailed ? { partial: true } : {}),
      };
    }

    const sessionEvents: SessionEvent[] = [];
    for (const row of messageRows) {
      const sessionId =
        typeof row.sessionId === "string" && row.sessionId.length > 0
          ? row.sessionId
          : null;
      if (!sessionId) continue;

      const role =
        row.role === "user" || row.role === "assistant" ? row.role : null;
      if (!role) continue;

      const timestamp = safeTimestamp(row.timestamp);
      if (!timestamp) continue;

      sessionEvents.push({
        sessionId,
        source: TOOL_ID,
        project: "unknown",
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
    return existsSync(this.dbPath);
  }

  listCacheInputs(): ParseCacheInputs {
    return { sqliteDbs: existsSync(this.dbPath) ? [this.dbPath] : [] };
  }
}

registerParser(new HermesParser());
