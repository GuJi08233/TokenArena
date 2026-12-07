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
import { readSqliteRowsReadonly } from "../infrastructure/sqlite";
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
    completed?: string | number;
  };
}

interface SqliteRow {
  messageId?: string | null;
  sessionID: string;
  parentSessionID?: string | null;
  role: string;
  created: string | number | null | undefined;
  completed?: string | number | null;
  modelID: string | null;
  tokens: string | null;
  rootPath: string | null;
}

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
    ) => Promise<SqliteRow[]>,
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
      if (result.entries.length > 0) {
        allEntries.push(...result.entries);
      }
      if (result.sessionEvents.length > 0) {
        allSessionEvents.push(...result.sessionEvents);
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
    const run = (query: string) =>
      this.queryRows
        ? this.queryRows(dbPath, query)
        : readSqliteRowsReadonly<SqliteRow>(dbPath, query);

    try {
      return await run(SQLITE_MESSAGE_WITH_SESSION_QUERY);
    } catch (error) {
      const message = (error as Error).message ?? "";
      if (
        message.includes("no such table") ||
        message.includes("no such column")
      ) {
        return run(SQLITE_LEGACY_MESSAGE_QUERY);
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
      const timing = completedAt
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
        ...parsedTokens,
        ...(timing.durationMs !== undefined
          ? { durationMs: timing.durationMs }
          : {}),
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

        const completedAt = safeTimestamp(data.time?.completed);
        const timing = completedAt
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
          ...parsedTokens,
          ...(timing.durationMs !== undefined
            ? { durationMs: timing.durationMs }
            : {}),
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
