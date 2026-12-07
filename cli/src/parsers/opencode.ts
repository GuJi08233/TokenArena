import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { withSqliteReadonlySession } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import { normalizeTiming } from "./shared/antigravity-meta";
import {
  extractProjectLeaf,
  parseOptionalTokenCount,
  safeTimestamp,
  stripUtf8Bom,
} from "./shared/parsing-utils";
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
    input?: unknown;
    output?: unknown;
    cache?: {
      read?: unknown;
      write?: unknown;
    };
    reasoning?: unknown;
  };
  path?: {
    root?: string;
  };
  time?: {
    created?: string | number;
    streamed?: string | number;
    completed?: string | number;
    firstToken?: string | number;
  };
}

// Gating queries (table inspection, migration state) and message rows share
// one loosely-typed row shape; message fields are validated where they are read.
type SqliteQueryRow = {
  messageId?: string | null;
  sessionID?: string;
  parentSessionID?: string | null;
  role?: string;
  created?: string | number | null;
  completed?: string | number | null;
  firstToken?: string | number | null;
  modelID?: string | null;
  tokens?: string | null;
  rootPath?: string | null;
  tableName?: string;
  count?: number | bigint | string;
  value?: string | null;
  [column: string]: unknown;
};

type SqliteRow = SqliteQueryRow & {
  sessionID: string;
  role: string;
  created: string | number | null | undefined;
};

interface RootParseOutcome {
  entries: TokenUsageEntry[];
  sessionEvents: SessionEvent[];
  incomplete?: boolean;
  partial?: boolean;
}

interface ParsedTokens {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

function parseTokenField(value: unknown): number | null {
  if (value === undefined || value === null) return 0;
  return parseOptionalTokenCount(value);
}

// OpenCode 的 input、output、reasoning 和缓存读写均为独立计数。
// Reject entries with any malformed present counter (negative, float, boolean, unsafe).
function parseOpenCodeTokens(
  tokens: OpenCodeMessage["tokens"] | null | undefined,
): ParsedTokens | null {
  if (!tokens || typeof tokens !== "object") return null;

  const inputTokens = parseTokenField(tokens.input);
  const outputTokens = parseTokenField(tokens.output);
  const reasoningTokens = parseTokenField(tokens.reasoning);
  const cachedTokens = parseTokenField(tokens.cache?.read);
  const cacheCreationTokens = parseTokenField(tokens.cache?.write);

  if (
    inputTokens === null ||
    outputTokens === null ||
    reasoningTokens === null ||
    cachedTokens === null ||
    cacheCreationTokens === null
  ) {
    return null;
  }

  if (
    inputTokens +
      outputTokens +
      reasoningTokens +
      cachedTokens +
      cacheCreationTokens ===
    0
  ) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
  };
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

const SQLITE_TABLES_QUERY = `SELECT name as tableName
  FROM sqlite_master
  WHERE type = 'table'
    AND name IN ('session', 'message', 'kv', 'session_message', 'session_v2')`;

// OpenCode records async v1->v2 migration progress in this kv key and only
// writes `{"phase":"completed"}` once legacy rows are fully copied.
const V1_MIGRATION_STATE_KEY = "migration.v1-v2";

const SQLITE_V1_MIGRATION_STATE_QUERY = `SELECT value as value
  FROM kv
  WHERE key = '${V1_MIGRATION_STATE_KEY}'`;

const SQLITE_LEGACY_MESSAGE_COUNT_QUERY = `SELECT COUNT(*) as count
  FROM message`;

const SQLITE_SESSION_MESSAGE_QUERY = `SELECT
  m.id as messageId,
  m.session_id as sessionID,
  s.parent_id as parentSessionID,
  m.type as role,
  COALESCE(json_extract(m.data, '$.time.created'), m.time_created) as created,
  COALESCE(json_extract(m.data, '$.time.streamed'), json_extract(m.data, '$.time.completed')) as completed,
  json_extract(m.data, '$.time.firstToken') as firstToken,
  json_extract(m.data, '$.model.id') as modelID,
  json_extract(m.data, '$.tokens') as tokens,
  s.directory as rootPath
  FROM session_message m
  LEFT JOIN session_v2 s ON s.id = m.session_id
  WHERE m.type IN ('user', 'assistant')
    AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)
  ORDER BY m.session_id, m.seq`;

const SQLITE_MESSAGE_WITH_SESSION_QUERY = `SELECT
  m.id as messageId,
  m.session_id as sessionID,
  s.parent_id as parentSessionID,
  json_extract(m.data, '$.role') as role,
  COALESCE(json_extract(m.data, '$.time.created'), json_extract(m.data, '$.created')) as created,
  json_extract(m.data, '$.time.completed') as completed,
  json_extract(m.data, '$.modelID') as modelID,
  json_extract(m.data, '$.tokens') as tokens,
  json_extract(m.data, '$.path.root') as rootPath
  FROM message m
  LEFT JOIN session s ON s.id = m.session_id`;

const SQLITE_LEGACY_MESSAGE_QUERY = `SELECT
  id as messageId,
  session_id as sessionID,
  json_extract(data, '$.role') as role,
  COALESCE(json_extract(data, '$.time.created'), json_extract(data, '$.created')) as created,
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
    const allEntries: TokenUsageEntry[] = [];
    const allSessionEvents: SessionEvent[] = [];
    const seen = new Set<string>();
    let incomplete = false;
    let partial = false;

    for (const rootDir of new Set(this.resolveRoots())) {
      const result = await this.parseRoot(rootDir, seen);
      incomplete ||= Boolean(result.incomplete);
      partial ||= Boolean(result.partial);
      for (const entry of result.entries) {
        allEntries.push(entry);
      }
      for (const event of result.sessionEvents) {
        allSessionEvents.push(event);
      }
    }

    return {
      buckets: aggregateToBuckets(allEntries),
      sessions: extractSessions(allSessionEvents, allEntries),
      ...(incomplete ? { incomplete: true } : {}),
      ...(partial ? { partial: true } : {}),
    };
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
  ): Promise<RootParseOutcome> {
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
    // Run table inspection, migration checks, and message querying in a single
    // read-only session so the sqlite3 CLI fallback spawns one process and a
    // busy WAL snapshot is copied at most once.
    const queryRows = this.queryRows;
    if (queryRows) {
      return await this.querySqliteMessagesWith(dbPath, (query) =>
        queryRows(dbPath, query),
      );
    }
    return withSqliteReadonlySession(dbPath, (session) =>
      this.querySqliteMessagesWith(dbPath, async (query) =>
        session.query<SqliteQueryRow>(query),
      ),
    );
  }

  private async querySqliteMessagesWith(
    _dbPath: string,
    run: (query: string) => Promise<SqliteQueryRow[]>,
  ): Promise<SqliteRow[]> {
    const tableRows = await run(SQLITE_TABLES_QUERY);
    const tables = new Set(
      tableRows.flatMap((row) =>
        typeof row.tableName === "string" ? [row.tableName] : [],
      ),
    );
    const hasV2Messages = tables.has("session_message");
    const hasV2Sessions = tables.has("session_v2");

    if (hasV2Messages !== hasV2Sessions) {
      throw new Error(
        "incomplete OpenCode v2 schema: session_message and session_v2 must both exist",
      );
    }

    if (hasV2Messages) {
      // OpenCode migrates v1 -> v2 asynchronously: it creates the empty v2
      // tables first, copies legacy rows in the background, and only then
      // marks kv's migration state completed. Reading v2 while legacy rows
      // remain and the migration has not finished would silently drop
      // history, so defer the whole root instead. Check legacy `message`
      // regardless of whether `session` exists (legacy message-only DBs).
      if (tables.has("message")) {
        const legacyCount = await run(SQLITE_LEGACY_MESSAGE_COUNT_QUERY);
        const legacyRows = Number(legacyCount[0]?.count ?? 0);
        if (legacyRows > 0) {
          if (!tables.has("kv")) {
            throw new Error(
              "OpenCode v1->v2 migration has not started: legacy message rows remain",
            );
          }
          const stateRows = await run(SQLITE_V1_MIGRATION_STATE_QUERY);
          const rawState = stateRows[0]?.value;
          let phase: unknown;
          try {
            phase =
              typeof rawState === "string"
                ? (JSON.parse(rawState) as { phase?: unknown })?.phase
                : (rawState as { phase?: unknown } | null)?.phase;
          } catch {
            phase = undefined;
          }
          if (phase !== "completed") {
            throw new Error(
              "OpenCode v1->v2 migration is not completed; legacy history may be partially copied",
            );
          }
        }
      }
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
  ): Promise<RootParseOutcome> {
    const rows = await this.querySqliteMessages(dbPath);

    if (rows.length === 0) {
      return { entries: [], sessionEvents: [] };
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
    let partial = false;

    for (const row of rows) {
      const timestamp = safeTimestamp(row.created);
      if (!timestamp) continue;

      const project = extractProjectLeaf(row.rootPath);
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

      let rawTokens: OpenCodeMessage["tokens"];
      try {
        rawTokens =
          typeof row.tokens === "string" ? JSON.parse(row.tokens) : row.tokens;
      } catch {
        partial = true;
        continue;
      }
      const parsedTokens = parseOpenCodeTokens(rawTokens);
      if (!parsedTokens) continue;

      const completedAt = safeTimestamp(row.completed);
      const firstTokenAt = safeTimestamp(row.firstToken);
      const durationMs = completedAt
        ? completedAt.getTime() - timestamp.getTime()
        : null;
      const ttftMs = firstTokenAt
        ? firstTokenAt.getTime() - timestamp.getTime()
        : null;
      const timing = normalizeTiming(durationMs, ttftMs, false);

      entries.push({
        sessionId: rootSessionId,
        source: "opencode",
        model: row.modelID || "unknown",
        project,
        timestamp,
        ...parsedTokens,
        ...(timing.durationMs !== undefined
          ? { durationMs: timing.durationMs }
          : {}),
        ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
      });
    }

    return {
      entries,
      sessionEvents,
      ...(partial ? { partial: true } : {}),
    };
  }

  private parseFromJson(
    messagesDir: string,
    seen: Set<string>,
  ): RootParseOutcome {
    if (!existsSync(messagesDir)) return { entries: [], sessionEvents: [] };

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    let partial = false;

    let sessionDirs: Dirent[];
    try {
      sessionDirs = readdirSync(messagesDir, { withFileTypes: true }).filter(
        (dirent) => dirent.isDirectory() && dirent.name.startsWith("ses_"),
      );
    } catch {
      return { entries: [], sessionEvents: [], partial: true };
    }

    for (const sessionDir of sessionDirs) {
      const sessionPath = join(messagesDir, sessionDir.name);
      let messageFiles: string[];
      try {
        messageFiles = readdirSync(sessionPath).filter((file) =>
          file.endsWith(".json"),
        );
      } catch {
        partial = true;
        continue;
      }

      for (const file of messageFiles) {
        const filePath = join(sessionPath, file);

        let data: OpenCodeMessage;
        try {
          data = JSON.parse(stripUtf8Bom(readFileSync(filePath, "utf-8")));
        } catch {
          partial = true;
          continue;
        }
        if (!data || typeof data !== "object") {
          partial = true;
          continue;
        }

        const timestamp = safeTimestamp(data.time?.created ?? data.created);
        if (!timestamp) continue;

        const project = extractProjectLeaf(data.path?.root);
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
        const parsedTokens = parseOpenCodeTokens(data.tokens);
        if (!parsedTokens) continue;

        const completedAt = safeTimestamp(
          data.time?.streamed ?? data.time?.completed,
        );
        const firstTokenAt = safeTimestamp(data.time?.firstToken);
        const durationMs = completedAt
          ? completedAt.getTime() - timestamp.getTime()
          : null;
        const ttftMs = firstTokenAt
          ? firstTokenAt.getTime() - timestamp.getTime()
          : null;
        const timing = normalizeTiming(durationMs, ttftMs, false);

        entries.push({
          sessionId: sessionDir.name,
          source: "opencode",
          model: data.modelID || "unknown",
          project,
          timestamp,
          ...parsedTokens,
          ...(timing.durationMs !== undefined
            ? { durationMs: timing.durationMs }
            : {}),
          ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
        });
      }
    }

    return {
      entries,
      sessionEvents,
      ...(partial ? { partial: true } : {}),
    };
  }
}

registerParser(new OpenCodeParser());
