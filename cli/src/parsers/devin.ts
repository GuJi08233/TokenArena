import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "devin";
const TOOL_NAME = "Devin CLI";

interface DevinMessage {
  role?: unknown;
  message_id?: unknown;
  metadata?: {
    request_id?: unknown;
    generation_model?: unknown;
    created_at?: unknown;
    metrics?: unknown;
  };
}

interface DevinSessionRow {
  id?: unknown;
  working_directory?: unknown;
  last_activity_at?: unknown;
}

interface DevinNodeRow {
  session_id?: unknown;
  chat_message?: unknown;
  created_at?: unknown;
}

interface DevinMessageEntry {
  message: DevinMessage;
  createdAt?: unknown;
}

interface DevinSource {
  id: string;
  project: string;
  updatedAt: number;
  messages: DevinMessageEntry[];
  filePath?: string;
}

export interface DevinParserOptions {
  sessionsDir?: string;
  queryRows?: SqliteQueryRows;
}

function expandHome(value: string, home = homedir()): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}

export function getDevinSessionsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.DEVIN_SESSIONS_DIR?.trim();
  if (override) return join(expandHome(override), "cli");

  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim();
    return appData
      ? join(appData, "devin", "cli")
      : join(homedir(), "AppData", "Roaming", "devin", "cli");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "devin", "cli");
  }
  const dataHome = env.XDG_DATA_HOME?.trim();
  return dataHome
    ? join(dataHome, "devin", "cli")
    : join(homedir(), ".local", "share", "devin", "cli");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  if (typeof value === "string" && !value.trim()) return 0;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function toTimestamp(value: unknown): Date | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  let date: Date;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // Devin's SQLite activity columns are Unix seconds; message metadata is
    // RFC 3339. Accept milliseconds too for older exported databases.
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric)) return null;
      date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
    } else {
      date = new Date(trimmed);
    }
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

function projectName(value: unknown): string {
  const path = text(value);
  if (!path) return "unknown";
  return (
    trimTrailingSeparators(path, "/\\").split(/[\\/]/).filter(Boolean).at(-1) ||
    "unknown"
  );
}

function parseMessage(value: unknown): DevinMessage | null {
  if (isRecord(value)) return value as DevinMessage;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? (parsed as DevinMessage) : null;
  } catch {
    return null;
  }
}

function messageTimestamp(
  message: DevinMessage,
  fallback?: unknown,
): Date | null {
  return (
    toTimestamp(message.metadata?.created_at) ?? toTimestamp(fallback) ?? null
  );
}

function usageTotal(entry: TokenUsageEntry): number {
  return (
    entry.inputTokens +
    entry.outputTokens +
    entry.reasoningTokens +
    entry.cachedTokens +
    (entry.cacheCreationTokens ?? 0)
  );
}

export class DevinParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly sessionsDir: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: DevinParserOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? getDevinSessionsDir();
    this.customQueryRows = options.queryRows;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: this.sessionsDir,
    };
  }

  isInstalled(): boolean {
    return (
      existsSync(join(this.sessionsDir, "sessions.db")) ||
      existsSync(join(this.sessionsDir, "sessions"))
    );
  }

  listCacheInputs(): ParseCacheInputs | null {
    const dbPath = join(this.sessionsDir, "sessions.db");
    const sqliteDbs = existsSync(dbPath) ? [dbPath] : [];
    const files: string[] = [];
    const sessionsPath = join(this.sessionsDir, "sessions");
    if (existsSync(sessionsPath)) {
      let entries: Dirent[];
      try {
        entries = readdirSync(sessionsPath, { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return null;
        }
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const logPath = join(sessionsPath, entry.name, "log.jsonl");
        try {
          if (statSync(logPath).isFile()) {
            files.push(logPath);
            const metaPath = join(sessionsPath, entry.name, "meta.json");
            if (existsSync(metaPath)) files.push(metaPath);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            return null;
          }
        }
      }
    }
    return { sqliteDbs, files };
  }

  // Active SQLite and WAL inputs deliberately have no listSourceFiles().
  async parse(): Promise<ParseResult> {
    const database = await this.readDatabaseSources();
    const fileStore = this.discoverFileSources();
    const sources = new Map<string, DevinSource>();
    for (const source of database.sources) sources.set(source.id, source);
    for (const source of fileStore.sources) {
      const current = sources.get(source.id);
      // A copied file store can be newer on disk without containing newer
      // activity. last_activity_at is Devin's own activity clock; ties keep
      // the file store, matching Devin's copy-on-first-run behaviour.
      if (!current || source.updatedAt >= current.updatedAt) {
        sources.set(source.id, source);
      }
    }

    const entries: TokenUsageEntry[] = [];
    const events: SessionEvent[] = [];
    const requests = new Map<string, TokenUsageEntry>();
    let incomplete = database.incomplete || fileStore.incomplete;
    let partial = database.partial;

    for (const source of [...sources.values()].sort((a, b) =>
      a.id.localeCompare(b.id),
    )) {
      const loaded = source.filePath
        ? this.readFileSource(source)
        : { messages: source.messages, incomplete: false, partial: false };
      incomplete ||= loaded.incomplete;
      partial ||= loaded.partial;
      const seenEvents = new Set<string>();

      for (const { message, createdAt } of loaded.messages) {
        const role = message.role;
        if (role !== "user" && role !== "assistant") continue;
        const timestamp = messageTimestamp(
          message,
          createdAt ?? (source.filePath ? undefined : source.updatedAt),
        );
        if (!timestamp) continue;

        const requestId = text(message.metadata?.request_id);
        const messageId = text(message.message_id);
        const eventId =
          role === "assistant"
            ? requestId || messageId
            : messageId || requestId;
        const eventKey = eventId
          ? `${role}:${eventId}`
          : `${role}:${timestamp.getTime()}`;
        if (seenEvents.has(eventKey)) continue;
        seenEvents.add(eventKey);
        events.push({
          sessionId: source.id,
          source: TOOL_ID,
          project: source.project,
          timestamp,
          role,
        });

        if (role !== "assistant" || !requestId) continue;
        const metrics = message.metadata?.metrics;
        if (!isRecord(metrics)) continue;
        const entry: TokenUsageEntry = {
          sessionId: source.id,
          source: TOOL_ID,
          model: text(message.metadata?.generation_model) || "unknown",
          project: source.project,
          timestamp,
          // Devin's input is already fresh input; cache reads/writes are
          // separate counters and output has no separately reported reasoning.
          inputTokens: tokenCount(metrics.input_tokens),
          outputTokens: tokenCount(metrics.output_tokens),
          reasoningTokens: 0,
          cachedTokens: tokenCount(metrics.cache_read_tokens),
          cacheCreationTokens: tokenCount(metrics.cache_creation_tokens),
        };
        if (usageTotal(entry) === 0) continue;

        const previous = requests.get(requestId);
        if (!previous || usageTotal(entry) > usageTotal(previous)) {
          requests.set(requestId, entry);
        }
      }
    }

    entries.push(
      ...[...requests.values()].sort(
        (a, b) =>
          a.timestamp.getTime() - b.timestamp.getTime() ||
          (a.sessionId ?? "").localeCompare(b.sessionId ?? ""),
      ),
    );
    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(events, entries),
      ...(incomplete ? { incomplete: true } : {}),
      ...(partial ? { partial: true } : {}),
    };
  }

  private async readDatabaseSources(): Promise<{
    sources: DevinSource[];
    incomplete: boolean;
    partial: boolean;
  }> {
    const dbPath = join(this.sessionsDir, "sessions.db");
    if (!existsSync(dbPath)) {
      return { sources: [], incomplete: false, partial: false };
    }

    try {
      const sessionsSql =
        "SELECT id, working_directory, last_activity_at FROM sessions";
      const nodesSql =
        "SELECT session_id, chat_message, created_at FROM message_nodes ORDER BY row_id";
      const customQueryRows = this.customQueryRows;
      const { sessionRows, nodeRows } = customQueryRows
        ? {
            sessionRows: await customQueryRows<DevinSessionRow>(
              dbPath,
              sessionsSql,
            ),
            nodeRows: await customQueryRows<DevinNodeRow>(dbPath, nodesSql),
          }
        : await withSqliteReadonlySession(dbPath, (session) => ({
            sessionRows: session.query<DevinSessionRow>(sessionsSql),
            nodeRows: session.query<DevinNodeRow>(nodesSql),
          }));
      const sources = new Map<string, DevinSource>();
      for (const row of sessionRows) {
        const id = text(row.id);
        if (!id) continue;
        sources.set(id, {
          id,
          project: projectName(row.working_directory),
          updatedAt: toTimestamp(row.last_activity_at)?.getTime() ?? 0,
          messages: [],
        });
      }

      let partial = false;
      for (const row of nodeRows) {
        const id = text(row.session_id);
        if (!id) continue;
        let source = sources.get(id);
        if (!source) {
          source = {
            id,
            project: "unknown",
            updatedAt: 0,
            messages: [],
          };
          sources.set(id, source);
        }
        const message = parseMessage(row.chat_message);
        if (!message) {
          partial = true;
          continue;
        }
        source.messages.push({ message, createdAt: row.created_at });
        const timestamp = messageTimestamp(message, row.created_at);
        if (timestamp) {
          source.updatedAt = Math.max(source.updatedAt, timestamp.getTime());
        }
      }
      if (partial) {
        process.stderr.write(
          "warn: devin contained an unreadable message node; partial usage was withheld.\n",
        );
      }
      return { sources: [...sources.values()], incomplete: false, partial };
    } catch (error) {
      process.stderr.write(
        `warn: devin sqlite parse failed (${(error as Error).message})\n`,
      );
      return { sources: [], incomplete: true, partial: false };
    }
  }

  private discoverFileSources(): {
    sources: DevinSource[];
    incomplete: boolean;
  } {
    const sessionsPath = join(this.sessionsDir, "sessions");
    if (!existsSync(sessionsPath)) return { sources: [], incomplete: false };
    const sources: DevinSource[] = [];
    let incomplete = false;
    let entries: Dirent[];
    try {
      entries = readdirSync(sessionsPath, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { sources, incomplete };
      }
      incomplete = true;
      process.stderr.write(
        `warn: devin session store could not be listed (${(error as Error).message})\n`,
      );
      return { sources, incomplete };
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const filePath = join(sessionsPath, entry.name, "log.jsonl");
      try {
        const stat = statSync(filePath);
        if (!stat.isFile()) continue;
        let updatedAt = stat.mtimeMs;
        let project = "unknown";
        try {
          const meta: unknown = JSON.parse(
            readFileSync(join(dirname(filePath), "meta.json"), "utf8"),
          );
          if (isRecord(meta)) {
            project = projectName(meta.working_directory);
            const metaAt =
              toTimestamp(meta.last_activity_at) ??
              toTimestamp(meta.updated_at);
            if (metaAt) updatedAt = metaAt.getTime();
          }
        } catch {
          // meta.json is optional; fall back to log.jsonl's mtime.
        }
        sources.push({
          id: entry.name,
          project,
          updatedAt,
          messages: [],
          filePath,
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        incomplete = true;
        process.stderr.write(
          `warn: devin session log could not be inspected (${(error as Error).message})\n`,
        );
      }
    }
    return { sources, incomplete };
  }

  private readFileSource(source: DevinSource): {
    messages: DevinMessageEntry[];
    incomplete: boolean;
    partial: boolean;
  } {
    const filePath = source.filePath;
    if (!filePath) {
      return { messages: source.messages, incomplete: false, partial: false };
    }
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      process.stderr.write(
        `warn: devin session log could not be read (${(error as Error).message})\n`,
      );
      return { messages: [], incomplete: true, partial: false };
    }

    const messages: DevinMessageEntry[] = [];
    let partial = false;
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed) || parsed.kind !== "node") continue;
        const node = parsed.node;
        if (!isRecord(node)) continue;
        const message = parseMessage(node.message);
        if (message) messages.push({ message, createdAt: node.created_at });
      } catch {
        partial = true;
      }
    }

    if (source.project === "unknown") {
      try {
        const meta: unknown = JSON.parse(
          readFileSync(join(dirname(filePath), "meta.json"), "utf8"),
        );
        if (isRecord(meta))
          source.project = projectName(meta.working_directory);
      } catch {
        // meta.json only supplies project metadata; its absence must not hide
        // otherwise valid token usage from log.jsonl.
      }
    }
    return { messages, incomplete: false, partial };
  }
}

registerParser(new DevinParser());
