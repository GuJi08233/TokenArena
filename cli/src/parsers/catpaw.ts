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
  parseOptionalTokenCount,
  safeTimestamp,
  safeTokenCount,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "catpaw";
const TOOL_NAME = "CatPaw";

type Row = Record<string, unknown>;
type CatPawTableName = "t_conversations" | "t_ui_messages";

interface CatPawTableSpec {
  table: CatPawTableName;
  required: readonly string[];
  optional: readonly string[];
}

const CATPAW_TABLES: Record<CatPawTableName, CatPawTableSpec> = {
  t_conversations: {
    table: "t_conversations",
    required: ["conversation_id"],
    optional: ["parent_conversation_id", "workspace_id"],
  },
  t_ui_messages: {
    table: "t_ui_messages",
    required: ["conversation_id", "message_type", "content", "create_time"],
    optional: ["id", "message_id"],
  },
};

interface CatPawUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

interface ResponseUsage {
  entry: TokenUsageEntry;
  total: number;
}

export interface CatPawParserOptions {
  dbPath?: string;
  queryRows?: SqliteQueryRows;
}

export function getCatPawDbPath(): string {
  return join(
    homedir(),
    ".sankuai",
    "CatPawAI",
    "sqliteDB",
    "globalCache.sqlite",
  );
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

function compareRowIds(left: unknown, right: unknown): number {
  if (
    typeof left === "number" &&
    typeof right === "number" &&
    Number.isFinite(left) &&
    Number.isFinite(right)
  ) {
    return left - right;
  }
  return String(left ?? "").localeCompare(String(right ?? ""));
}

function missingColumnName(error: unknown): string | null {
  const match = /no such column:\s*["'`]?([A-Za-z0-9_]+)["'`]?/i.exec(
    (error as Error).message,
  );
  return match?.[1] ?? null;
}

function projectName(value: unknown): string {
  let path = text(value);
  if (!path || path === "defaultWorkspace") return "unknown";
  if (path.toLowerCase().endsWith(".code-workspace")) {
    const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    if (separator > 0) path = path.slice(0, separator);
  }
  return extractProjectLeaf(path);
}

function parseContent(value: unknown): Row | null {
  if (isRecord(value)) return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseUsage(value: unknown): CatPawUsage | null {
  if (!isRecord(value)) return null;
  const prompt = safeTokenCount(value.prompt_tokens);
  const completion = safeTokenCount(value.completion_tokens);
  let inputTokens = prompt;
  let cachedTokens = 0;

  // A standalone cache_read_tokens/cacheReadTokens is additional to prompt
  // tokens (Anthropic). OpenAI's prompt_tokens_details.cached_tokens is already
  // included in prompt_tokens and must be removed from fresh input. If a
  // wrapper emits a zero placeholder cache_read_tokens alongside a positive
  // OpenAI prompt_tokens_details.cached_tokens, prefer the populated detail.
  const explicitCacheRead =
    parseOptionalTokenCount(value.cache_read_tokens) ??
    parseOptionalTokenCount(value.cacheReadTokens);
  const detailedCacheRead = isRecord(value.prompt_tokens_details)
    ? safeTokenCount(value.prompt_tokens_details.cached_tokens)
    : null;

  if (
    explicitCacheRead !== null &&
    (explicitCacheRead > 0 || !detailedCacheRead)
  ) {
    cachedTokens = explicitCacheRead;
  } else if (detailedCacheRead !== null) {
    cachedTokens = detailedCacheRead;
    inputTokens = Math.max(0, prompt - cachedTokens);
  }

  const cacheCreationTokens =
    parseOptionalTokenCount(value.cache_write_tokens) ??
    safeTokenCount(value.cacheWriteTokens);
  return {
    inputTokens,
    outputTokens: completion,
    cachedTokens,
    cacheCreationTokens,
  };
}

function usageTotal(usage: CatPawUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cachedTokens +
    usage.cacheCreationTokens
  );
}

function resolveRoot(
  conversationId: string,
  conversations: Map<string, Row>,
  cache: Map<string, string>,
): string {
  const cached = cache.get(conversationId);
  if (cached) return cached;
  const path: string[] = [];
  const positions = new Map<string, number>();
  let current = conversationId;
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
    const parent = text(conversations.get(current)?.parent_conversation_id);
    if (!parent || !conversations.has(parent)) {
      root = current;
      break;
    }
    current = parent;
  }
  for (const id of path) cache.set(id, root);
  return root;
}

export class CatPawParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dbPath: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: CatPawParserOptions = {}) {
    this.dbPath = options.dbPath ?? getCatPawDbPath();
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

  // CatPaw writes to WAL while the IDE is open; database mtime is not a
  // complete change signal, so no listSourceFiles() is exposed.
  async parse(): Promise<ParseResult> {
    if (!this.isInstalled()) return { buckets: [], sessions: [] };

    let conversationRows: Row[];
    let messageRows: Row[];
    try {
      const customQueryRows = this.customQueryRows;
      if (customQueryRows) {
        const readCustomTable = async (
          spec: CatPawTableSpec,
        ): Promise<Row[]> => {
          const optionalCols = [...spec.optional];
          while (true) {
            const cols = [...spec.required, ...optionalCols];
            try {
              return await customQueryRows<Row>(
                this.dbPath,
                `SELECT ${cols.join(", ")} FROM ${spec.table}`,
              );
            } catch (error) {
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
        conversationRows = await readCustomTable(CATPAW_TABLES.t_conversations);
        messageRows = await readCustomTable(CATPAW_TABLES.t_ui_messages);
      } else {
        ({ conversationRows, messageRows } = await withSqliteReadonlySession(
          this.dbPath,
          (session) => {
            const readSessionTable = (spec: CatPawTableSpec): Row[] => {
              const info = session.query<Row>(
                `PRAGMA table_info(${spec.table})`,
              );
              const available = new Set(
                info.map((col) => text(col.name)).filter(Boolean),
              );
              if (available.size === 0) {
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
              conversationRows: readSessionTable(CATPAW_TABLES.t_conversations),
              messageRows: readSessionTable(CATPAW_TABLES.t_ui_messages),
            };
          },
        ));
      }
    } catch (error) {
      process.stderr.write(
        `warn: catpaw sqlite parse failed (${(error as Error).message})\n`,
      );
      return { buckets: [], sessions: [], incomplete: true };
    }

    const conversations = new Map<string, Row>();
    for (const row of conversationRows) {
      const id = text(row.conversation_id);
      if (id) conversations.set(id, row);
    }
    const rootCache = new Map<string, string>();
    const projects = new Map<string, string>();
    const rootFor = (id: string): string =>
      resolveRoot(id, conversations, rootCache);
    const projectFor = (root: string): string => {
      let project = projects.get(root);
      if (!project) {
        project = projectName(conversations.get(root)?.workspace_id);
        projects.set(root, project);
      }
      return project;
    };

    const events: SessionEvent[] = [];
    const eventSessionIds = new Set<string>();
    const lastEventAt = new Map<string, number>();
    const pickedModels = new Map<string, string>();
    const responses = new Map<string, ResponseUsage>();
    let partial = false;
    const sortedRows = messageRows
      .map((row, index) => {
        const timestamp = safeTimestamp(row.create_time);
        return {
          row,
          index,
          timestamp,
          at: timestamp?.getTime() ?? 0,
        };
      })
      .sort(
        (left, right) =>
          left.at - right.at ||
          compareRowIds(left.row.id, right.row.id) ||
          left.index - right.index,
      );

    for (const { row, index, timestamp } of sortedRows) {
      const conversationId = text(row.conversation_id);
      if (!conversationId || !timestamp) continue;
      const content = parseContent(row.content);
      if (!content) {
        if (text(row.content)) partial = true;
        continue;
      }
      const root = rootFor(conversationId);
      const own = root === conversationId;
      const project = projectFor(root);
      const messageType = text(row.message_type);
      const eventCountBefore = events.length;

      if (messageType === "user_prompt") {
        if (own) {
          const editor = isRecord(content.submitEditorState)
            ? content.submitEditorState
            : undefined;
          const prompt = text(content.content) || text(editor?.contentText);
          const selectedModel = text(editor?.selectedModelName);
          if (selectedModel) pickedModels.set(root, selectedModel);
          if (prompt) {
            events.push({
              sessionId: root,
              source: TOOL_ID,
              project,
              timestamp,
              role: "user",
            });
          }
        }
      } else if (
        messageType === "text" ||
        messageType === "thinking" ||
        messageType === "tool"
      ) {
        if (messageType !== "text" || text(content.content)) {
          events.push({
            sessionId: root,
            source: TOOL_ID,
            project,
            timestamp,
            role: "assistant",
          });
        }
      }
      if (events.length > eventCountBefore) {
        eventSessionIds.add(root);
        lastEventAt.set(
          root,
          Math.max(lastEventAt.get(root) ?? 0, timestamp.getTime()),
        );
      }

      const usage = parseUsage(content.tokenUsage);
      if (!usage || usageTotal(usage) === 0) continue;
      const responseId = text(content.responseId);
      const messageId =
        idText(row.message_id) || idText(row.id) || String(index + 1);
      const key = responseId
        ? `response:${responseId}`
        : `message:${conversationId}:${messageId}`;
      const explicitModel = text(content.actualUseModelName);
      const pickedModel = pickedModels.get(root) || "";
      const model = explicitModel || pickedModel || "unknown";
      const entry: TokenUsageEntry = {
        sessionId: root,
        source: TOOL_ID,
        model,
        project,
        timestamp,
        ...usage,
        // CatPaw's completion count already includes reasoning.
        reasoningTokens: 0,
      };
      const previous = responses.get(key);
      if (!previous) {
        responses.set(key, { entry, total: usageTotal(usage) });
      } else if (usageTotal(usage) > previous.total) {
        const preservedModel =
          explicitModel ||
          (previous.entry.model !== "unknown"
            ? previous.entry.model
            : pickedModel || "unknown");
        responses.set(key, {
          entry: { ...entry, model: preservedModel },
          total: usageTotal(usage),
        });
      } else if (explicitModel) {
        previous.entry.model = explicitModel;
      } else if (previous.entry.model === "unknown" && model !== "unknown") {
        previous.entry.model = model;
      }
    }

    const entries = [...responses.values()].map((response) => response.entry);
    for (const entry of entries) {
      const sessionId = entry.sessionId;
      if (!sessionId) continue;
      if (
        !eventSessionIds.has(sessionId) ||
        entry.timestamp.getTime() > (lastEventAt.get(sessionId) ?? 0)
      ) {
        events.push({
          sessionId,
          source: TOOL_ID,
          project: entry.project,
          timestamp: entry.timestamp,
          role: "assistant",
        });
        eventSessionIds.add(sessionId);
        lastEventAt.set(sessionId, entry.timestamp.getTime());
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(events, entries),
      ...(partial ? { partial: true } : {}),
    };
  }
}

registerParser(new CatPawParser());
