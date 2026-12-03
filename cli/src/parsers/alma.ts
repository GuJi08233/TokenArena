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
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "alma";
const TOOL_NAME = "Alma";
const REQUIRED_ID = "__tokenarena_required_id";
const REQUIRED_THREAD_ID = "__tokenarena_required_thread_id";
const REQUIRED_MESSAGE = "__tokenarena_required_message";

type Row = Record<string, unknown>;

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

function tokenCount(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  if (typeof value === "string" && !value.trim()) return 0;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function toTimestamp(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let date: Date;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric)) return null;
      date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      date = new Date(`${trimmed}T00:00:00.000Z`);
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
      if (parts.length === 3 && parts[2]) return parts[2];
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
      const readAll = async (
        runQuery: <TRow>(sql: string) => Promise<TRow[]> | TRow[],
      ) => {
        const readTable = async (
          table:
            | "chat_threads"
            | "chat_messages"
            | "usage_records"
            | "aux_usage_records"
            | "workspaces",
          requiredProjection: string,
          optional = false,
        ): Promise<Row[]> => {
          try {
            return await runQuery<Row>(
              `SELECT *, ${requiredProjection} FROM ${table}`,
            );
          } catch (error) {
            if (optional && isMissingTable(error)) return [];
            throw error;
          }
        };
        return {
          threads: await readTable("chat_threads", `id AS ${REQUIRED_ID}`),
          messages: await readTable(
            "chat_messages",
            `thread_id AS ${REQUIRED_THREAD_ID}, message AS ${REQUIRED_MESSAGE}`,
          ),
          usage: await readTable(
            "usage_records",
            `thread_id AS ${REQUIRED_THREAD_ID}`,
          ),
          auxUsage: await readTable(
            "aux_usage_records",
            `thread_id AS ${REQUIRED_THREAD_ID}`,
            true,
          ),
          workspaces: await readTable(
            "workspaces",
            `id AS ${REQUIRED_ID}, path AS ${REQUIRED_MESSAGE}`,
            true,
          ),
        };
      };
      const customQueryRows = this.customQueryRows;
      ({ threads, messages, usage, auxUsage, workspaces } = customQueryRows
        ? await readAll((sql) => customQueryRows(this.dbPath, sql))
        : await withSqliteReadonlySession(this.dbPath, (session) =>
            readAll((sql) => session.query(sql)),
          ));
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
        toTimestamp(row.timestamp) ??
        toTimestamp(row.created_at) ??
        toTimestamp(row.updated_at) ??
        toTimestamp(thread?.updated_at) ??
        toTimestamp(thread?.created_at);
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
          toTimestamp(row.timestamp) ??
          toTimestamp(row.created_at) ??
          toTimestamp(row.date) ??
          toTimestamp(thread?.updated_at) ??
          toTimestamp(thread?.created_at) ??
          toTimestamp(lastMessageAt.get(threadId));
        if (!timestamp) continue;

        const input = tokenCount(row.input_tokens);
        const cachedTokens = tokenCount(row.cached_input_tokens);
        const cacheCreationTokens = tokenCount(row.cache_write_input_tokens);
        const outputTokens = tokenCount(row.output_tokens);
        const entry: TokenUsageEntry = {
          sessionId: threadId || undefined,
          source: TOOL_ID,
          model: normalizeModel(row.model, row.provider_id),
          project: projectName(
            workspacePaths.get(idText(thread?.workspace_id)),
          ),
          timestamp,
          // Alma's input includes both cache categories; output already
          // includes reasoning, so no separate reasoning counter is added.
          inputTokens: Math.max(0, input - cachedTokens - cacheCreationTokens),
          outputTokens,
          reasoningTokens: 0,
          cachedTokens,
          cacheCreationTokens,
        };
        if (
          entry.inputTokens +
            entry.outputTokens +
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
