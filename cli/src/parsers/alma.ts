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
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "alma";
const TOOL_NAME = "Alma";

type Row = Record<string, unknown>;
type AlmaTableName =
  | "chat_threads"
  | "chat_messages"
  | "usage_records"
  | "aux_usage_records"
  | "workspaces";

interface AlmaTableSpec {
  table: AlmaTableName;
  required: readonly string[];
  optional: readonly string[];
  optionalTable?: boolean;
}

const ALMA_TABLES: Record<AlmaTableName, AlmaTableSpec> = {
  chat_threads: {
    table: "chat_threads",
    required: ["id"],
    optional: [
      "workspace_id",
      "is_incognito",
      "title",
      "metadata",
      "created_at",
      "updated_at",
    ],
  },
  chat_messages: {
    table: "chat_messages",
    required: ["thread_id", "message"],
    optional: [
      "id",
      "timestamp",
      "created_at",
      "updated_at",
      "metadata",
      "parent_tool_call_id",
    ],
  },
  usage_records: {
    table: "usage_records",
    required: ["thread_id"],
    optional: [
      "id",
      "model",
      "provider_id",
      "input_tokens",
      "output_tokens",
      "cached_input_tokens",
      "cache_write_input_tokens",
      "reasoning_tokens",
      "timestamp",
      "created_at",
      "date",
    ],
  },
  aux_usage_records: {
    table: "aux_usage_records",
    required: ["thread_id"],
    optional: [
      "id",
      "model",
      "provider_id",
      "input_tokens",
      "output_tokens",
      "cached_input_tokens",
      "cache_write_input_tokens",
      "reasoning_tokens",
      "timestamp",
      "created_at",
      "date",
    ],
    optionalTable: true,
  },
  workspaces: {
    table: "workspaces",
    required: ["id", "path"],
    optional: [],
    optionalTable: true,
  },
};

export interface AlmaParserOptions {
  dbPath?: string;
  queryRows?: SqliteQueryRows;
}

export function getAlmaDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim();
    return appData
      ? join(appData, "alma", "chat_threads.db")
      : join(homedir(), "AppData", "Roaming", "alma", "chat_threads.db");
  }
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "alma",
      "chat_threads.db",
    );
  }
  const configHome = env.XDG_CONFIG_HOME?.trim();
  return configHome
    ? join(configHome, "alma", "chat_threads.db")
    : join(homedir(), ".config", "alma", "chat_threads.db");
}

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function idText(value: unknown): string {
  if (typeof value === "number" && Number.isSafeInteger(value)) {
    return String(value);
  }
  return text(value);
}

function projectName(value: unknown): string {
  return extractProjectLeaf(text(value));
}

function normalizeModel(modelValue: unknown, providerValue: unknown): string {
  const model = text(modelValue);
  if (!model) return "unknown";
  let provider = text(providerValue);
  if (!provider) {
    const separator = model.indexOf(":");
    if (separator > 0) provider = model.slice(0, separator);
  }
  if (provider && model.startsWith(`${provider}:`)) {
    const rest = model.slice(provider.length + 1);
    if (provider === "plugin") {
      const parts = rest.split(":");
      const pluginModel = parts.slice(2).join(":").trim();
      if (parts.length >= 3 && pluginModel) return pluginModel;
    }
    if (rest) return rest;
  }
  return model;
}

function excludedThread(thread: Row): boolean {
  if (
    thread.is_incognito === 1 ||
    thread.is_incognito === "1" ||
    thread.is_incognito === true
  ) {
    return true;
  }
  if (text(thread.title).startsWith("⏰ Cron:")) return true;
  try {
    const metadata: unknown = JSON.parse(text(thread.metadata) || "{}");
    return isRecord(metadata) && metadata.isCron === true;
  } catch {
    return false;
  }
}

function isMissingTable(error: unknown): boolean {
  return /no such table:/i.test((error as Error).message);
}

function missingColumnName(error: unknown): string | null {
  const match = /no such column:\s*["'`]?([A-Za-z0-9_]+)["'`]?/i.exec(
    (error as Error).message,
  );
  return match?.[1] ?? null;
}

export class AlmaParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dbPath: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: AlmaParserOptions = {}) {
    this.dbPath = options.dbPath ?? getAlmaDbPath();
    this.customQueryRows = options.queryRows;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: dirname(this.dbPath),
    };
  }

  isInstalled(): boolean {
    return existsSync(this.dbPath);
  }

  listCacheInputs(): ParseCacheInputs {
    return { sqliteDbs: existsSync(this.dbPath) ? [this.dbPath] : [] };
  }

  // Alma is a live WAL database; main-file mtime cannot detect its changes.
  async parse(): Promise<ParseResult> {
    if (!this.isInstalled()) return { buckets: [], sessions: [] };

    let threads: Row[];
    let messages: Row[];
    let usage: Row[];
    let auxUsage: Row[];
    let workspaces: Row[];
    try {
      const customQueryRows = this.customQueryRows;
      if (customQueryRows) {
        const readCustomTable = async (spec: AlmaTableSpec): Promise<Row[]> => {
          const optionalCols = [...spec.optional];
          while (true) {
            const cols = [...spec.required, ...optionalCols];
            try {
              return await customQueryRows<Row>(
                this.dbPath,
                `SELECT ${cols.join(", ")} FROM ${spec.table}`,
              );
            } catch (error) {
              if (spec.optionalTable && isMissingTable(error)) return [];
              const missing = missingColumnName(error);
              if (missing) {
                const optIndex = optionalCols.indexOf(missing);
                if (optIndex >= 0) {
                  optionalCols.splice(optIndex, 1);
                  continue;
                }
              }
              throw error;
            }
          }
        };
        threads = await readCustomTable(ALMA_TABLES.chat_threads);
        messages = await readCustomTable(ALMA_TABLES.chat_messages);
        usage = await readCustomTable(ALMA_TABLES.usage_records);
        auxUsage = await readCustomTable(ALMA_TABLES.aux_usage_records);
        workspaces = await readCustomTable(ALMA_TABLES.workspaces);
      } else {
        ({ threads, messages, usage, auxUsage, workspaces } =
          await withSqliteReadonlySession(this.dbPath, (session) => {
            const readSessionTable = (spec: AlmaTableSpec): Row[] => {
              const info = session.query<Row>(
                `PRAGMA table_info(${spec.table})`,
              );
              const available = new Set(
                info.map((col) => text(col.name)).filter(Boolean),
              );
              if (available.size === 0) {
                if (spec.optionalTable) return [];
                throw new Error(`no such table: ${spec.table}`);
              }
              for (const requiredCol of spec.required) {
                if (!available.has(requiredCol)) {
                  throw new Error(`no such column: ${requiredCol}`);
                }
              }
              const cols = [
                ...spec.required,
                ...spec.optional.filter((col) => available.has(col)),
              ];
              return session.query<Row>(
                `SELECT ${cols.join(", ")} FROM ${spec.table}`,
              );
            };
            return {
              threads: readSessionTable(ALMA_TABLES.chat_threads),
              messages: readSessionTable(ALMA_TABLES.chat_messages),
              usage: readSessionTable(ALMA_TABLES.usage_records),
              auxUsage: readSessionTable(ALMA_TABLES.aux_usage_records),
              workspaces: readSessionTable(ALMA_TABLES.workspaces),
            };
          }));
      }
    } catch (error) {
      process.stderr.write(
        `warn: alma sqlite parse failed (${(error as Error).message})\n`,
      );
      return { buckets: [], sessions: [], incomplete: true };
    }

    const threadById = new Map<string, Row>();
    const excluded = new Set<string>();
    for (const thread of threads) {
      const id = idText(thread.id);
      if (!id) continue;
      threadById.set(id, thread);
      if (excludedThread(thread)) excluded.add(id);
    }
    const workspacePaths = new Map<string, string>();
    for (const workspace of workspaces) {
      const id = idText(workspace.id);
      if (id) workspacePaths.set(id, text(workspace.path));
    }

    const events: SessionEvent[] = [];
    const eventSessionIds = new Set<string>();
    const lastMessageAt = new Map<string, number>();
    let partial = false;
    for (const row of messages) {
      const threadId = idText(row.thread_id);
      if (!threadId || excluded.has(threadId)) continue;
      const thread = threadById.get(threadId);
      const timestamp =
        safeTimestamp(row.timestamp) ??
        safeTimestamp(row.created_at) ??
        safeTimestamp(row.updated_at) ??
        safeTimestamp(thread?.updated_at) ??
        safeTimestamp(thread?.created_at);
      if (!timestamp) continue;

      const rawMessage = text(row.message);
      if (!rawMessage) continue;
      let message: unknown;
      try {
        message = JSON.parse(rawMessage);
      } catch {
        partial = true;
        continue;
      }
      if (!isRecord(message)) continue;
      let metadata: unknown;
      try {
        metadata = JSON.parse(text(row.metadata) || "{}");
      } catch {
        metadata = {};
      }
      if (isRecord(metadata) && metadata.isCompactionIndicator === true) {
        continue;
      }
      const role = message.role;
      if (role !== "user" && role !== "assistant") continue;
      // A subagent's user message is the parent's tool instruction, not a
      // second prompt from the person. Its assistant activity still belongs
      // to the same thread and contributes to session timing.
      if (role === "user" && idText(row.parent_tool_call_id)) continue;

      const project = projectName(
        workspacePaths.get(idText(thread?.workspace_id)),
      );
      events.push({
        sessionId: threadId,
        source: TOOL_ID,
        project,
        timestamp,
        role,
      });
      eventSessionIds.add(threadId);
      lastMessageAt.set(
        threadId,
        Math.max(lastMessageAt.get(threadId) ?? 0, timestamp.getTime()),
      );
    }

    const entries: TokenUsageEntry[] = [];
    const seenUsage = new Set<string>();
    const latestUsageAnchor = new Map<
      string,
      { timestamp: Date; project: string }
    >();
    for (const [kind, rows] of [
      ["usage", usage],
      ["aux", auxUsage],
    ] as const) {
      for (const row of rows) {
        const threadId = idText(row.thread_id);
        if (threadId && excluded.has(threadId)) continue;
        const id = idText(row.id);
        if (id) {
          const key = `${kind}:${id}`;
          if (seenUsage.has(key)) continue;
          seenUsage.add(key);
        }
        const thread = threadId ? threadById.get(threadId) : undefined;
        const timestamp =
          safeTimestamp(row.timestamp) ??
          safeTimestamp(row.created_at) ??
          safeTimestamp(row.date) ??
          safeTimestamp(thread?.updated_at) ??
          safeTimestamp(thread?.created_at) ??
          safeTimestamp(lastMessageAt.get(threadId));
        if (!timestamp) continue;

        const input = safeTokenCount(row.input_tokens);
        const cachedTokens = safeTokenCount(row.cached_input_tokens);
        const cacheCreationTokens = safeTokenCount(
          row.cache_write_input_tokens,
        );
        const outputTokens = safeTokenCount(row.output_tokens);
        // Alma's input includes both cache categories; output normally already
        // includes reasoning, so only surface reasoning_tokens exceeding output.
        const reasoningTokens = Math.max(
          0,
          safeTokenCount(row.reasoning_tokens) - outputTokens,
        );
        const entry: TokenUsageEntry = {
          sessionId: threadId || undefined,
          source: TOOL_ID,
          model: normalizeModel(row.model, row.provider_id),
          project: projectName(
            workspacePaths.get(idText(thread?.workspace_id)),
          ),
          timestamp,
          inputTokens: Math.max(0, input - cachedTokens - cacheCreationTokens),
          outputTokens,
          reasoningTokens,
          cachedTokens,
          cacheCreationTokens,
        };
        if (
          entry.inputTokens +
            entry.outputTokens +
            entry.reasoningTokens +
            entry.cachedTokens +
            (entry.cacheCreationTokens ?? 0) ===
          0
        ) {
          continue;
        }
        entries.push(entry);
        if (threadId) {
          const current = latestUsageAnchor.get(threadId);
          if (!current || timestamp.getTime() > current.timestamp.getTime()) {
            latestUsageAnchor.set(threadId, {
              timestamp,
              project: entry.project,
            });
          }
        }
      }
    }

    // Usage-only threads still need an anchor for extractSessions(), and a late
    // usage record can extend lastMessageAt without double-counting every reply
    // already emitted from chat_messages.
    for (const [threadId, anchor] of latestUsageAnchor) {
      if (
        !eventSessionIds.has(threadId) ||
        anchor.timestamp.getTime() > (lastMessageAt.get(threadId) ?? 0)
      ) {
        events.push({
          sessionId: threadId,
          source: TOOL_ID,
          project: anchor.project,
          timestamp: anchor.timestamp,
          role: "assistant",
        });
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(events, entries),
      ...(partial ? { partial: true } : {}),
    };
  }
}

registerParser(new AlmaParser());
