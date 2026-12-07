import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { readSqliteRowsReadonly } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import { normalizeTiming } from "./shared/antigravity-meta";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const DEFAULT_DATA_DIR = join(homedir(), ".local", "share", "opencode");

const TOOL: ToolDefinition = {
  id: "opencode",
  name: "OpenCode",
  dataDir: DEFAULT_DATA_DIR,
};

interface OpenCodeMessage {
  id?: string;
  sessionID?: string;
  role?: string;
  created?: string | number;
  modelID?: string;
  tokens?: {
    input?: number;
    output?: number;
    cache?: {
      read?: number;
      write?: number;
    };
    reasoning?: number;
  };
  path?: {
    root?: string;
  };
  time?: {
    created?: string | number;
    completed?: string | number;
  };
}

interface SqliteRow {
  messageId?: string | null;
  sessionID: string;
  parentSessionID?: string | null;
  role: string;
  created: string | number;
  completed?: string | number | null;
  modelID: string | null;
  tokens: string | null;
  rootPath: string | null;
}

interface SqliteTableRow {
  tableName: string;
}

type SqliteQueryRow = SqliteRow | SqliteTableRow;

// OpenCode 的 input、output、reasoning 和缓存读写均为独立计数。
function hasTokens(tokens: NonNullable<OpenCodeMessage["tokens"]>): boolean {
  return [
    tokens.input,
    tokens.output,
    tokens.reasoning,
    tokens.cache?.read,
    tokens.cache?.write,
  ].some((value) => typeof value === "number" && value !== 0);
}

function seenMessage(
  seen: Set<string>,
  sessionId: string | undefined,
  messageId: string | null | undefined,
): boolean {
  // 只有原生会话/消息身份可跨根去重；缺失 ID 时不能用相同用量推定同一请求。
  if (!sessionId || !messageId) return false;
  const key = JSON.stringify([sessionId, messageId]);
  if (seen.has(key)) return true;
  seen.add(key);
  return false;
}

function getOpenCodeDataDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [
    env.TOKEN_ARENA_OPENCODE_DIR,
    env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "opencode") : undefined,
    DEFAULT_DATA_DIR,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "opencode") : undefined,
    env.APPDATA ? join(env.APPDATA, "opencode") : undefined,
  ].filter((value): value is string => Boolean(value));

  return Array.from(new Set(dirs));
}

const SQLITE_MESSAGE_WITH_SESSION_QUERY = `SELECT
  m.id as messageId,
  m.session_id as sessionID,
  s.parent_id as parentSessionID,
  json_extract(m.data, '$.role') as role,
  json_extract(m.data, '$.time.created') as created,
  json_extract(m.data, '$.time.completed') as completed,
  json_extract(m.data, '$.modelID') as modelID,
  json_extract(m.data, '$.tokens') as tokens,
  json_extract(m.data, '$.path.root') as rootPath
  FROM message m
  LEFT JOIN session s ON s.id = m.session_id`;

const SQLITE_TABLES_QUERY = `SELECT name as tableName
  FROM sqlite_master
  WHERE type = 'table'
    AND name IN ('session_message', 'session_v2')`;

const SQLITE_SESSION_MESSAGE_QUERY = `SELECT
  m.id as messageId,
  m.session_id as sessionID,
  s.parent_id as parentSessionID,
  m.type as role,
  COALESCE(json_extract(m.data, '$.time.created'), m.time_created) as created,
  json_extract(m.data, '$.model.id') as modelID,
  json_extract(m.data, '$.tokens') as tokens,
  s.directory as rootPath
  FROM session_message m
  LEFT JOIN session_v2 s ON s.id = m.session_id
  WHERE m.type IN ('user', 'assistant')
  ORDER BY m.session_id, m.seq`;

const SQLITE_LEGACY_MESSAGE_QUERY = `SELECT
  id as messageId,
  session_id as sessionID,
  json_extract(data, '$.role') as role,
  json_extract(data, '$.time.created') as created,
  json_extract(data, '$.time.completed') as completed,
  json_extract(data, '$.modelID') as modelID,
  json_extract(data, '$.tokens') as tokens,
  json_extract(data, '$.path.root') as rootPath
  FROM message`;

function resolveRootSessionId(
  sessionId: string,
  parentBySession: ReadonlyMap<string, string>,
  cache: Map<string, string>,
): string {
  const cached = cache.get(sessionId);
  if (cached) return cached;

  const path: string[] = [];
  const positions = new Map<string, number>();
  let current = sessionId;
  let root = current;

  while (true) {
    const cachedRoot = cache.get(current);
    if (cachedRoot) {
      root = cachedRoot;
      break;
    }

    const position = positions.get(current);
    if (position !== undefined) {
      root = path.slice(position).sort()[0] ?? current;
      break;
    }

    positions.set(current, path.length);
    path.push(current);

    const parent = parentBySession.get(current);
    if (!parent || parent === current) {
      root = current;
      break;
    }

    current = parent;
  }

  for (const id of path) {
    cache.set(id, root);
  }

  return root;
}

export class OpenCodeParser implements IParser {
  readonly tool = TOOL;

  constructor(
    private readonly resolveRoots: () => string[] = getOpenCodeDataDirs,
    private readonly queryRows?: (
      dbPath: string,
      query: string,
    ) => Promise<SqliteQueryRow[]>,
  ) {}

  async parse(): Promise<ParseResult> {
    const buckets: ParseResult["buckets"] = [];
    const sessions: ParseResult["sessions"] = [];
    const seen = new Set<string>();
    let incomplete = false;

    for (const rootDir of new Set(this.resolveRoots())) {
      const result = await this.parseRoot(rootDir, seen);
      incomplete ||= Boolean(result.incomplete);
      if (result.buckets.length > 0) {
        buckets.push(...result.buckets);
      }
      if (result.sessions.length > 0) {
        sessions.push(...result.sessions);
      }
    }

    return { buckets, sessions, ...(incomplete ? { incomplete: true } : {}) };
  }

  isInstalled(): boolean {
    return this.resolveRoots().some((dir) => existsSync(dir));
  }

  listCacheInputs(): ParseCacheInputs {
    const sqliteDbs: string[] = [];
    const files: string[] = [];
    for (const rootDir of new Set(this.resolveRoots())) {
      const dbPath = join(rootDir, "opencode.db");
      if (existsSync(dbPath)) {
        sqliteDbs.push(dbPath);
        continue;
      }
      const messagesDir = join(rootDir, "storage", "message");
      if (!existsSync(messagesDir)) continue;
      try {
        for (const sessionDir of readdirSync(messagesDir, {
          withFileTypes: true,
        })) {
          if (!sessionDir.isDirectory() || !sessionDir.name.startsWith("ses_"))
            continue;
          const sessionPath = join(messagesDir, sessionDir.name);
          try {
            for (const file of readdirSync(sessionPath)) {
              if (file.endsWith(".json")) {
                files.push(join(sessionPath, file));
              }
            }
          } catch {
            // Ignore unreadable session directories.
          }
        }
      } catch {
        // Ignore unreadable messages directories.
      }
    }
    return { sqliteDbs, files };
  }

  private async parseRoot(
    rootDir: string,
    seen: Set<string>,
  ): Promise<ParseResult> {
    const dbPath = join(rootDir, "opencode.db");
    const messagesDir = join(rootDir, "storage", "message");

    if (existsSync(dbPath)) {
      try {
        return await this.parseFromSqlite(dbPath, seen);
      } catch (err) {
        process.stderr.write(
          `warn: opencode sqlite parse failed (${(err as Error).message}), trying legacy json...\n`,
        );
        return { ...this.parseFromJson(messagesDir, seen), incomplete: true };
      }
    }

    return this.parseFromJson(messagesDir, seen);
  }

  private async querySqliteMessages(dbPath: string): Promise<SqliteRow[]> {
    const run = (query: string) =>
      this.queryRows
        ? this.queryRows(dbPath, query)
        : readSqliteRowsReadonly<SqliteQueryRow>(dbPath, query);

    const tableRows = await run(SQLITE_TABLES_QUERY);
    const tables = new Set(
      tableRows.flatMap((row) => ("tableName" in row ? [row.tableName] : [])),
    );
    const hasV2Messages = tables.has("session_message");
    const hasV2Sessions = tables.has("session_v2");

    if (hasV2Messages !== hasV2Sessions) {
      throw new Error(
        "incomplete OpenCode v2 schema: session_message and session_v2 must both exist",
      );
    }

    if (hasV2Messages) {
      return (await run(SQLITE_SESSION_MESSAGE_QUERY)) as SqliteRow[];
    }

    try {
      return (await run(SQLITE_MESSAGE_WITH_SESSION_QUERY)) as SqliteRow[];
    } catch (error) {
      const message = (error as Error).message ?? "";
      if (
        message.includes("no such table") ||
        message.includes("no such column")
      ) {
        return (await run(SQLITE_LEGACY_MESSAGE_QUERY)) as SqliteRow[];
      }
      throw error;
    }
  }

  private async parseFromSqlite(
    dbPath: string,
    seen: Set<string>,
  ): Promise<ParseResult> {
    const rows = await this.querySqliteMessages(dbPath);

    if (rows.length === 0) {
      return { buckets: [], sessions: [] };
    }

    const parentBySession = new Map<string, string>();
    for (const row of rows) {
      const sessionId = row.sessionID?.trim();
      const parentId =
        typeof row.parentSessionID === "string"
          ? row.parentSessionID.trim()
          : "";
      if (sessionId && parentId && parentId !== sessionId) {
        parentBySession.set(sessionId, parentId);
      }
    }
    const rootCache = new Map<string, string>();
    const resolveRoot = (sessionId: string) =>
      resolveRootSessionId(sessionId, parentBySession, rootCache);

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];

    for (const row of rows) {
      const timestamp = new Date(row.created);
      if (Number.isNaN(timestamp.getTime())) continue;

      const project = row.rootPath ? basename(row.rootPath) : "unknown";
      const rawSessionId = row.sessionID || "unknown";
      const rootSessionId =
        rawSessionId === "unknown" ? rawSessionId : resolveRoot(rawSessionId);
      const isSubagent = rootSessionId !== rawSessionId;
      if (row.role !== "user" && row.role !== "assistant") continue;
      if (seenMessage(seen, row.sessionID, row.messageId)) continue;

      // Subagent user messages are delegated tasks from the parent agent, not human prompts.
      if (!(row.role === "user" && isSubagent)) {
        sessionEvents.push({
          sessionId: rootSessionId,
          source: "opencode",
          project,
          timestamp,
          role: row.role === "user" ? "user" : "assistant",
        });
      }

      if (row.role !== "assistant") continue;

      let tokens: OpenCodeMessage["tokens"];
      try {
        tokens =
          typeof row.tokens === "string" ? JSON.parse(row.tokens) : row.tokens;
      } catch {
        continue;
      }
      if (!tokens || !hasTokens(tokens)) continue;

      const completedAt =
        row.completed !== null && row.completed !== undefined
          ? new Date(row.completed)
          : null;
      const timing =
        completedAt && !Number.isNaN(completedAt.getTime())
          ? normalizeTiming(
              completedAt.getTime() - timestamp.getTime(),
              undefined,
              false,
            )
          : {};

      entries.push({
        sessionId: rootSessionId,
        source: "opencode",
        model: row.modelID || "unknown",
        project,
        timestamp,
        inputTokens: tokens.input || 0,
        outputTokens: tokens.output || 0,
        reasoningTokens: tokens.reasoning || 0,
        cachedTokens: tokens.cache?.read || 0,
        cacheCreationTokens: tokens.cache?.write || 0,
        ...(timing.durationMs !== undefined
          ? { durationMs: timing.durationMs }
          : {}),
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }

  private parseFromJson(messagesDir: string, seen: Set<string>): ParseResult {
    if (!existsSync(messagesDir)) return { buckets: [], sessions: [] };

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];

    let sessionDirs: Dirent[];
    try {
      sessionDirs = readdirSync(messagesDir, { withFileTypes: true }).filter(
        (dirent) => dirent.isDirectory() && dirent.name.startsWith("ses_"),
      );
    } catch {
      return { buckets: [], sessions: [] };
    }

    for (const sessionDir of sessionDirs) {
      const sessionPath = join(messagesDir, sessionDir.name);
      let messageFiles: string[];
      try {
        messageFiles = readdirSync(sessionPath).filter((file) =>
          file.endsWith(".json"),
        );
      } catch {
        continue;
      }

      for (const file of messageFiles) {
        const filePath = join(sessionPath, file);

        let data: OpenCodeMessage;
        try {
          data = JSON.parse(readFileSync(filePath, "utf-8"));
        } catch {
          continue;
        }

        const created = data.time?.created ?? data.created;
        if (!created) continue;
        const timestamp = new Date(created);
        if (Number.isNaN(timestamp.getTime())) continue;

        const rootPath = data.path?.root;
        const project = rootPath ? basename(rootPath) : "unknown";
        if (data.role !== "user" && data.role !== "assistant") continue;
        if (seenMessage(seen, data.sessionID || sessionDir.name, data.id))
          continue;

        sessionEvents.push({
          sessionId: sessionDir.name,
          source: "opencode",
          project,
          timestamp,
          role: data.role === "user" ? "user" : "assistant",
        });

        if (data.role !== "assistant") continue;
        const tokens = data.tokens;
        if (!tokens || !hasTokens(tokens)) continue;

        const completedAt = data.time?.completed
          ? new Date(data.time.completed)
          : null;
        const timing =
          completedAt && !Number.isNaN(completedAt.getTime())
            ? normalizeTiming(
                completedAt.getTime() - timestamp.getTime(),
                undefined,
                false,
              )
            : {};

        entries.push({
          sessionId: sessionDir.name,
          source: "opencode",
          model: data.modelID || "unknown",
          project,
          timestamp,
          inputTokens: tokens.input || 0,
          outputTokens: tokens.output || 0,
          reasoningTokens: tokens.reasoning || 0,
          cachedTokens: tokens.cache?.read || 0,
          cacheCreationTokens: tokens.cache?.write || 0,
          ...(timing.durationMs !== undefined
            ? { durationMs: timing.durationMs }
            : {}),
        });
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }
}

registerParser(new OpenCodeParser());
