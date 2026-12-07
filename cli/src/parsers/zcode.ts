import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { hasInvalidTokenCounts } from "../domain/token-usage";
import type {
  ParseResult,
  SessionMetadata,
  SessionModelUsage,
  TokenUsageEntry,
} from "../domain/types";
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import { normalizeTiming } from "./shared/antigravity-meta";
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "zcode";
const TOOL_NAME = "ZCode";
const DEFAULT_DB_PATH = join(homedir(), ".zcode", "cli", "db", "db.sqlite");

const MODEL_USAGE_QUERY = `SELECT
  model_usage.session_id as sessionId,
  session.directory as directory,
  model_usage.model_id as model,
  model_usage.started_at as startedAt,
  model_usage.duration_ms as durationMs,
  model_usage.time_to_first_token_ms as ttftMs,
  model_usage.input_tokens as inputTokens,
  model_usage.output_tokens as outputTokens,
  model_usage.reasoning_tokens as reasoningTokens,
  model_usage.cache_read_input_tokens as cacheReadInputTokens,
  model_usage.cache_creation_input_tokens as cacheCreationInputTokens
  FROM model_usage
  LEFT JOIN session ON session.id = model_usage.session_id
  WHERE model_usage.input_tokens > 0
    OR model_usage.output_tokens > 0
    OR model_usage.reasoning_tokens > 0
    OR model_usage.cache_read_input_tokens > 0
    OR model_usage.cache_creation_input_tokens > 0`;

const LEGACY_MODEL_USAGE_QUERY = `SELECT
  model_usage.session_id as sessionId,
  session.directory as directory,
  model_usage.model_id as model,
  model_usage.started_at as startedAt,
  model_usage.input_tokens as inputTokens,
  model_usage.output_tokens as outputTokens,
  model_usage.reasoning_tokens as reasoningTokens,
  model_usage.cache_read_input_tokens as cacheReadInputTokens,
  model_usage.cache_creation_input_tokens as cacheCreationInputTokens
  FROM model_usage
  LEFT JOIN session ON session.id = model_usage.session_id
  WHERE model_usage.input_tokens > 0
    OR model_usage.output_tokens > 0
    OR model_usage.reasoning_tokens > 0
    OR model_usage.cache_read_input_tokens > 0
    OR model_usage.cache_creation_input_tokens > 0`;

const SESSION_QUERY = `SELECT
  id,
  parent_id as parentId,
  directory,
  time_created as timeCreated,
  time_updated as timeUpdated
  FROM session`;

const LEGACY_SESSION_QUERY = `SELECT
  id,
  directory,
  time_created as timeCreated,
  time_updated as timeUpdated
  FROM session`;

const MESSAGE_QUERY = `SELECT
  session_id as sessionId,
  time_created as timeCreated,
  json_extract(data, '$.role') as role,
  json_extract(data, '$.time.created') as dataTimeCreated
  FROM message
  ORDER BY time_created`;

const TURN_USAGE_QUERY = `SELECT
  session_id as sessionId,
  duration_ms as durationMs
  FROM turn_usage
  WHERE duration_ms IS NOT NULL`;

interface ZCodeModelUsageRow {
  sessionId?: unknown;
  directory?: unknown;
  model?: unknown;
  startedAt?: unknown;
  durationMs?: unknown;
  ttftMs?: unknown;
  inputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  cacheReadInputTokens?: unknown;
  cacheCreationInputTokens?: unknown;
}

interface ZCodeSessionRow {
  id?: unknown;
  parentId?: unknown;
  directory?: unknown;
  timeCreated?: unknown;
  timeUpdated?: unknown;
}

interface ZCodeMessageRow {
  sessionId?: unknown;
  timeCreated?: unknown;
  role?: unknown;
  dataTimeCreated?: unknown;
  data?: unknown;
}

interface ZCodeTurnUsageRow {
  sessionId?: unknown;
  durationMs?: unknown;
}

interface ZCodeMessageData {
  role?: unknown;
  time?: {
    created?: unknown;
  };
}

type ZCodeSessionDraft = {
  sessionId: string;
  source: string;
  project: string;
  firstMessageAt: Date | null;
  lastMessageAt: Date | null;
  fallbackFirstAt: Date | null;
  fallbackLastAt: Date | null;
  activeSeconds: number;
  messageCount: number;
  userMessageCount: number;
  userPromptHours: number[];
};

export interface ZCodeParserOptions {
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

function toPositiveDurationMs(value: unknown): number {
  if (typeof value === "boolean" || value === null || value === undefined) {
    return 0;
  }
  if (typeof value === "string" && value.trim().length === 0) {
    return 0;
  }
  const numberValue = Number(value);
  return Number.isFinite(numberValue) && numberValue > 0 ? numberValue : 0;
}

function getString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseUnixMillis(value: unknown): Date | null {
  return safeTimestamp(value);
}

function isMissingSchemaError(error: unknown): boolean {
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

function parseMessageData(value: unknown): ZCodeMessageData | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as ZCodeMessageData;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function getOrCreateDraft(
  drafts: Map<string, ZCodeSessionDraft>,
  sessionId: string,
  project: string,
): ZCodeSessionDraft {
  const existing = drafts.get(sessionId);
  if (existing) {
    if (existing.project === "unknown" && project !== "unknown") {
      existing.project = project;
    }
    return existing;
  }

  const next: ZCodeSessionDraft = {
    sessionId,
    source: TOOL_ID,
    project,
    firstMessageAt: null,
    lastMessageAt: null,
    fallbackFirstAt: null,
    fallbackLastAt: null,
    activeSeconds: 0,
    messageCount: 0,
    userMessageCount: 0,
    userPromptHours: new Array(24).fill(0),
  };

  drafts.set(sessionId, next);
  return next;
}

function resolveRootSessionId(
  sessionId: string,
  knownSessions: ReadonlySet<string>,
  parentBySession: ReadonlyMap<string, string>,
  cache: Map<string, string>,
): string {
  const cached = cache.get(sessionId);
  if (cached) {
    return cached;
  }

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
    if (!parent || !knownSessions.has(parent)) {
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

function buildSessionUsage(
  entries: TokenUsageEntry[],
  resolveRoot: (sessionId: string) => string,
) {
  const usageBySession = new Map<string, Map<string, SessionModelUsage>>();

  for (const entry of entries) {
    if (!entry.sessionId || hasInvalidTokenCounts(entry)) {
      continue;
    }

    const rootSessionId = resolveRoot(entry.sessionId);
    let byModel = usageBySession.get(rootSessionId);
    if (!byModel) {
      byModel = new Map<string, SessionModelUsage>();
      usageBySession.set(rootSessionId, byModel);
    }

    const cacheCreationTokens = entry.cacheCreationTokens ?? 0;
    const totalTokens =
      entry.inputTokens +
      entry.outputTokens +
      entry.reasoningTokens +
      entry.cachedTokens +
      cacheCreationTokens;
    const existing = byModel.get(entry.model);

    if (existing) {
      existing.inputTokens += entry.inputTokens;
      existing.outputTokens += entry.outputTokens;
      existing.reasoningTokens += entry.reasoningTokens;
      existing.cachedTokens += entry.cachedTokens;
      existing.cacheCreationTokens =
        (existing.cacheCreationTokens ?? 0) + cacheCreationTokens;
      existing.totalTokens += totalTokens;
      continue;
    }

    byModel.set(entry.model, {
      model: entry.model,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      reasoningTokens: entry.reasoningTokens,
      cachedTokens: entry.cachedTokens,
      cacheCreationTokens,
      totalTokens,
    });
  }

  return usageBySession;
}

function buildSessions(input: {
  sessionRows: ZCodeSessionRow[];
  messageRows: ZCodeMessageRow[];
  turnRows: ZCodeTurnUsageRow[];
  entries: TokenUsageEntry[];
}): SessionMetadata[] {
  const knownSessions = new Set<string>();
  const parentBySession = new Map<string, string>();

  for (const row of input.sessionRows) {
    const sessionId = getString(row.id);
    if (!sessionId) {
      continue;
    }
    knownSessions.add(sessionId);
    const parentId = getString(row.parentId);
    if (parentId) {
      parentBySession.set(sessionId, parentId);
    }
  }

  const rootCache = new Map<string, string>();
  const resolveRoot = (sessionId: string) =>
    resolveRootSessionId(sessionId, knownSessions, parentBySession, rootCache);

  const drafts = new Map<string, ZCodeSessionDraft>();

  for (const row of input.sessionRows) {
    const sessionId = getString(row.id);
    if (!sessionId) {
      continue;
    }

    const rootId = resolveRoot(sessionId);
    const isRoot = rootId === sessionId;
    const project = extractProjectLeaf(getString(row.directory));
    const draft = getOrCreateDraft(drafts, rootId, project);
    if (isRoot && project !== "unknown") {
      draft.project = project;
    }

    const createdAt = parseUnixMillis(row.timeCreated);
    const updatedAt = parseUnixMillis(row.timeUpdated);
    if (
      createdAt &&
      (!draft.fallbackFirstAt || createdAt < draft.fallbackFirstAt)
    ) {
      draft.fallbackFirstAt = createdAt;
    }
    if (
      updatedAt &&
      (!draft.fallbackLastAt || updatedAt > draft.fallbackLastAt)
    ) {
      draft.fallbackLastAt = updatedAt;
    }
  }

  for (const row of input.messageRows) {
    const sessionId = getString(row.sessionId);
    if (!sessionId) {
      continue;
    }

    const data =
      row.role === undefined &&
      row.dataTimeCreated === undefined &&
      row.data !== undefined
        ? parseMessageData(row.data)
        : null;
    const rawRole = row.role ?? data?.role;
    const role = rawRole === "user" || rawRole === "assistant" ? rawRole : null;
    if (!role) {
      continue;
    }

    const rawCreated =
      row.dataTimeCreated !== undefined
        ? row.dataTimeCreated
        : data?.time?.created;
    const timestamp =
      parseUnixMillis(rawCreated) ?? parseUnixMillis(row.timeCreated);
    if (!timestamp) {
      continue;
    }

    const rootId = resolveRoot(sessionId);
    const isSubagent = rootId !== sessionId;
    const draft = getOrCreateDraft(drafts, rootId, "unknown");

    if (!draft.firstMessageAt || timestamp < draft.firstMessageAt) {
      draft.firstMessageAt = timestamp;
    }
    if (!draft.lastMessageAt || timestamp > draft.lastMessageAt) {
      draft.lastMessageAt = timestamp;
    }

    // Subagent user messages are delegated prompts from the parent agent, not
    // human prompts; fold only assistant replies and timing into the root.
    if (role === "user" && isSubagent) {
      continue;
    }

    draft.messageCount += 1;

    if (role === "user") {
      draft.userMessageCount += 1;
      draft.userPromptHours[timestamp.getUTCHours()] += 1;
    }
  }

  for (const row of input.turnRows) {
    const sessionId = getString(row.sessionId);
    if (!sessionId) {
      continue;
    }

    const draft = getOrCreateDraft(drafts, resolveRoot(sessionId), "unknown");
    draft.activeSeconds += Math.round(
      toPositiveDurationMs(row.durationMs) / 1000,
    );
  }

  const usageBySession = buildSessionUsage(input.entries, resolveRoot);
  const host = hostname().replace(/\.local$/, "");

  return Array.from(drafts.values())
    .map((draft): SessionMetadata | null => {
      const firstMessageAt = draft.firstMessageAt ?? draft.fallbackFirstAt;
      const lastMessageAt =
        draft.lastMessageAt ?? draft.fallbackLastAt ?? firstMessageAt;

      if (!firstMessageAt || !lastMessageAt) {
        return null;
      }

      const modelUsages = Array.from(
        usageBySession.get(draft.sessionId)?.values() ?? [],
      ).sort((left, right) => {
        if (right.totalTokens !== left.totalTokens) {
          return right.totalTokens - left.totalTokens;
        }

        return left.model.localeCompare(right.model);
      });
      const inputTokens = modelUsages.reduce(
        (sum, usage) => sum + usage.inputTokens,
        0,
      );
      const outputTokens = modelUsages.reduce(
        (sum, usage) => sum + usage.outputTokens,
        0,
      );
      const reasoningTokens = modelUsages.reduce(
        (sum, usage) => sum + usage.reasoningTokens,
        0,
      );
      const cachedTokens = modelUsages.reduce(
        (sum, usage) => sum + usage.cachedTokens,
        0,
      );
      const cacheCreationTokens = modelUsages.reduce(
        (sum, usage) => sum + (usage.cacheCreationTokens ?? 0),
        0,
      );
      const totalTokens = modelUsages.reduce(
        (sum, usage) => sum + usage.totalTokens,
        0,
      );
      const durationSeconds = Math.max(
        0,
        Math.round((lastMessageAt.getTime() - firstMessageAt.getTime()) / 1000),
      );

      return {
        source: draft.source,
        project: draft.project,
        sessionHash: createHash("sha256")
          .update(draft.sessionId)
          .digest("hex")
          .slice(0, 16),
        hostname: host,
        firstMessageAt: firstMessageAt.toISOString(),
        lastMessageAt: lastMessageAt.toISOString(),
        durationSeconds,
        // Turn durations can overlap (parallel tool calls), so the sum may
        // exceed the wall-clock span of the session.
        activeSeconds: Math.min(draft.activeSeconds, durationSeconds),
        messageCount: draft.messageCount,
        userMessageCount: draft.userMessageCount,
        userPromptHours: draft.userPromptHours,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedTokens,
        cacheCreationTokens,
        totalTokens,
        primaryModel: modelUsages[0]?.model ?? "",
        modelUsages,
      };
    })
    .filter((session): session is SessionMetadata => session !== null);
}

export class ZCodeParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dbPath: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: ZCodeParserOptions = {}) {
    this.dbPath = options.dbPath || DEFAULT_DB_PATH;
    this.customQueryRows = options.queryRows;
    this.tool = createToolDefinition(this.dbPath);
  }

  private async loadDatabaseRows(): Promise<{
    usageRows: ZCodeModelUsageRow[];
    sessionDetails: {
      sessionRows: ZCodeSessionRow[];
      messageRows: ZCodeMessageRow[];
      turnRows: ZCodeTurnUsageRow[];
    } | null;
    incomplete: boolean;
  }> {
    if (this.customQueryRows) {
      const queryRows = this.customQueryRows;
      const usageRows = await queryRows<ZCodeModelUsageRow>(
        this.dbPath,
        MODEL_USAGE_QUERY,
      );
      try {
        const querySessionRows = async (): Promise<ZCodeSessionRow[]> => {
          try {
            return await queryRows<ZCodeSessionRow>(this.dbPath, SESSION_QUERY);
          } catch (error) {
            const message = (error as Error).message ?? "";
            if (message.includes("parent_id")) {
              return queryRows<ZCodeSessionRow>(
                this.dbPath,
                LEGACY_SESSION_QUERY,
              );
            }
            throw error;
          }
        };
        const [sessionRows, messageRows, turnRows] = await Promise.all([
          querySessionRows(),
          queryRows<ZCodeMessageRow>(this.dbPath, MESSAGE_QUERY),
          queryRows<ZCodeTurnUsageRow>(this.dbPath, TURN_USAGE_QUERY),
        ]);
        return {
          usageRows,
          sessionDetails: { sessionRows, messageRows, turnRows },
          incomplete: false,
        };
      } catch (error) {
        return {
          usageRows,
          sessionDetails: null,
          incomplete: !isMissingSchemaError(error),
        };
      }
    }

    return withSqliteReadonlySession(this.dbPath, (session) => {
      let usageRows: ZCodeModelUsageRow[];
      try {
        usageRows = session.query<ZCodeModelUsageRow>(MODEL_USAGE_QUERY);
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (message.includes("no such column")) {
          usageRows = session.query<ZCodeModelUsageRow>(
            LEGACY_MODEL_USAGE_QUERY,
          );
        } else {
          throw error;
        }
      }
      try {
        let sessionRows: ZCodeSessionRow[];
        try {
          sessionRows = session.query<ZCodeSessionRow>(SESSION_QUERY);
        } catch (error) {
          const message = (error as Error).message ?? "";
          if (message.includes("parent_id")) {
            sessionRows = session.query<ZCodeSessionRow>(LEGACY_SESSION_QUERY);
          } else {
            throw error;
          }
        }
        const messageRows = session.query<ZCodeMessageRow>(MESSAGE_QUERY);
        const turnRows = session.query<ZCodeTurnUsageRow>(TURN_USAGE_QUERY);
        return {
          usageRows,
          sessionDetails: { sessionRows, messageRows, turnRows },
          incomplete: false,
        };
      } catch (error) {
        return {
          usageRows,
          sessionDetails: null,
          incomplete: !isMissingSchemaError(error),
        };
      }
    });
  }

  async parse(): Promise<ParseResult> {
    if (!existsSync(this.dbPath)) {
      return { buckets: [], sessions: [] };
    }

    const { usageRows, sessionDetails, incomplete } =
      await this.loadDatabaseRows();
    const entries: TokenUsageEntry[] = [];

    for (const row of usageRows) {
      const timestamp = parseUnixMillis(row.startedAt);
      if (!timestamp) {
        continue;
      }

      // ZCode stores the AI SDK totals as-is: input_tokens already includes
      // cache reads and writes, and output_tokens already includes reasoning
      // (ZCode's own computed_total_tokens is just input + output). Split the
      // subsets out so they are not counted twice.
      const cachedTokens = safeTokenCount(row.cacheReadInputTokens);
      const cacheCreationTokens = safeTokenCount(row.cacheCreationInputTokens);
      const inputTokens = Math.max(
        0,
        safeTokenCount(row.inputTokens) - cachedTokens - cacheCreationTokens,
      );
      const reasoningTokens = safeTokenCount(row.reasoningTokens);
      const outputTokens = Math.max(
        0,
        safeTokenCount(row.outputTokens) - reasoningTokens,
      );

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

      const rawDuration =
        row.durationMs !== null && row.durationMs !== undefined
          ? Number(row.durationMs)
          : undefined;
      const rawTtft =
        row.ttftMs !== null && row.ttftMs !== undefined
          ? Number(row.ttftMs)
          : undefined;
      const timing = normalizeTiming(rawDuration, rawTtft, false);

      entries.push({
        sessionId: getString(row.sessionId) ?? undefined,
        source: TOOL_ID,
        model: getString(row.model) ?? "unknown",
        project: extractProjectLeaf(getString(row.directory)),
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
    }

    if (!sessionDetails) {
      return {
        buckets: aggregateToBuckets(entries),
        sessions: [],
        ...(incomplete ? { incomplete: true } : {}),
      };
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: buildSessions({
        ...sessionDetails,
        entries,
      }),
    };
  }

  isInstalled(): boolean {
    return existsSync(this.dbPath);
  }

  listCacheInputs(): ParseCacheInputs {
    return { sqliteDbs: existsSync(this.dbPath) ? [this.dbPath] : [] };
  }
}

registerParser(new ZCodeParser());
