import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { aggregateToBuckets } from "../../domain/aggregator";
import { extractSessions } from "../../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../../domain/types";
import { findJsonlFiles, readFileSafe } from "../../infrastructure/fs/utils";
import type { IParser, ToolDefinition } from "../types";
import { normalizeTiming } from "./antigravity-meta";
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./parsing-utils";

interface PiUsage {
  input?: unknown;
  inputTokens?: unknown;
  output?: unknown;
  outputTokens?: unknown;
  cacheRead?: unknown;
  cacheReadTokens?: unknown;
  cache_read?: unknown;
  cacheWrite?: unknown;
  cacheWriteTokens?: unknown;
  cache_write?: unknown;
  reasoningOutputTokens?: unknown;
  thinkingTokens?: unknown;
  thoughts?: unknown;
}

interface PiEvent {
  type?: unknown;
  id?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  usage?: PiUsage;
  summary?: unknown;
  message?: {
    role?: unknown;
    timestamp?: unknown;
    durationMs?: unknown;
    duration?: unknown;
    ttft?: unknown;
    model?: unknown;
    responseModel?: unknown;
    provider?: unknown;
    responseId?: unknown;
    api?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
    stopReason?: unknown;
    errorMessage?: unknown;
    content?: unknown;
    usage?: PiUsage;
  };
}

export interface PiSessionSource {
  directory: string;
  /** Defaults to Pi's recursive JSONL discovery. */
  findFiles?: (directory: string) => string[];
  /** Flat session stores have no project directory in their path. */
  projectFromFile?: (filePath: string, directory: string) => string;
}

export function extractPiProjectFromCwd(cwd: string): string {
  return extractProjectLeaf(cwd);
}

/** Direct `*.jsonl` discovery for Pi-compatible flat session stores. */
export function findDirectJsonlFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];

  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => {
        if (!entry.name.endsWith(".jsonl")) return false;
        if (entry.isFile()) return true;
        if (entry.isSymbolicLink()) {
          try {
            return statSync(join(directory, entry.name)).isFile();
          } catch {
            return false;
          }
        }
        return false;
      })
      .map((entry) => join(directory, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function findSourceFiles(source: PiSessionSource): string[] {
  return (source.findFiles ?? findJsonlFiles)(source.directory).sort();
}

export function findPiSessionFiles(sources: PiSessionSource[]): string[] {
  return sources.flatMap(findSourceFiles);
}

function getUsageNumber(usage: PiUsage, ...keys: Array<keyof PiUsage>): number {
  for (const key of keys) {
    const value = usage[key];
    if (value !== undefined && value !== null) {
      return safeTokenCount(value);
    }
  }

  return 0;
}

function parseTimestamp(value: unknown): Date | null {
  return safeTimestamp(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function usageIdentity(
  row: PiEvent,
  kind: string,
  usage: PiUsage,
  sessionId: string,
) {
  const message = row.message;
  const rowId = typeof row.id === "string" && row.id.length > 0 ? row.id : null;
  const rowTimestamp = row.timestamp ?? message?.timestamp;
  const semantic = createHash("sha256")
    .update(
      canonicalJson({
        kind,
        ...(rowTimestamp === undefined ? { sessionId } : {}),
        timestamp: row.timestamp,
        messageTimestamp: message?.timestamp,
        provider: message?.provider,
        model: message?.model,
        responseModel: message?.responseModel,
        responseId: message?.responseId,
        api: message?.api,
        toolCallId: message?.toolCallId,
        toolName: message?.toolName,
        stopReason: message?.stopReason,
        errorMessage: message?.errorMessage,
        content: message?.content,
        summary: row.summary,
        usage,
      }),
    )
    .digest("hex");
  return {
    semantic,
    request: rowId
      ? JSON.stringify([kind, rowId, rowTimestamp ?? sessionId])
      : semantic,
    hasId: rowId !== null,
  };
}

function nonUsageEventKey(
  sessionId: string,
  role: "user" | "assistant",
  row: PiEvent,
  timestamp: Date,
): { key: string; hasId: boolean } {
  const rowId = typeof row.id === "string" && row.id.length > 0 ? row.id : null;
  if (rowId) {
    return {
      key: JSON.stringify([sessionId, role, "id", rowId, timestamp.getTime()]),
      hasId: true,
    };
  }
  const contentHash = createHash("sha256")
    .update(
      canonicalJson({
        content: row.message?.content,
        errorMessage: row.message?.errorMessage,
        stopReason: row.message?.stopReason,
      }),
    )
    .digest("hex");
  return {
    key: JSON.stringify([
      sessionId,
      role,
      "ts",
      timestamp.getTime(),
      contentHash,
    ]),
    hasId: false,
  };
}

function parsePiJsonl(content: string): { rows: PiEvent[]; partial: boolean } {
  const rows: PiEvent[] = [];
  let partial = false;
  for (const line of stripUtf8Bom(content).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      partial = true;
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      partial = true;
      continue;
    }
    rows.push(parsed as PiEvent);
  }
  return { rows, partial };
}

export function parsePiSessions(
  toolId: string,
  sources: PiSessionSource[],
): ParseResult {
  const discovered = sources.flatMap((source) =>
    findSourceFiles(source).map((filePath) => ({ filePath, source })),
  );
  if (discovered.length === 0) {
    return { buckets: [], sessions: [] };
  }

  const entries: TokenUsageEntry[] = [];
  const sessionEvents: SessionEvent[] = [];
  const seenRequests = new Set<string>();
  const seenSemantics = new Set<string>();
  const legacySemantics = new Set<string>();
  const seenNonUsageEventIds = new Set<string>();
  const seenNonUsageEventCounts = new Map<string, number>();
  let partial = false;

  for (const { filePath, source } of discovered) {
    const content = readFileSafe(filePath);
    if (content === null) {
      if (existsSync(filePath)) partial = true;
      continue;
    }
    if (!content) continue;

    const parsed = parsePiJsonl(content);
    partial ||= parsed.partial;
    const rows = parsed.rows;
    if (rows.length === 0) continue;

    let sessionId = filePath;
    let project =
      source.projectFromFile?.(filePath, source.directory) ?? "unknown";
    let sessionTimestamp: Date | null = null;

    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      if (row.type !== "session") continue;
      if (typeof row.id === "string" && row.id.trim()) {
        sessionId = row.id;
      }
      if (typeof row.cwd === "string" && row.cwd.trim()) {
        project = extractPiProjectFromCwd(row.cwd);
      }
      sessionTimestamp = parseTimestamp(row.timestamp);
      break;
    }

    let fallbackTimestamp = sessionTimestamp;
    if (!fallbackTimestamp) {
      try {
        fallbackTimestamp = safeTimestamp(statSync(filePath).mtime);
      } catch {
        // 扫描途中被删除的文件只能使用行内时间，不能伪造当前时间。
      }
    }

    const fileNonUsageCounts = new Map<string, number>();
    const pushDedupedEvent = (
      role: "user" | "assistant",
      row: PiEvent,
      timestamp: Date,
    ): void => {
      const eventIdentity = nonUsageEventKey(sessionId, role, row, timestamp);
      if (eventIdentity.hasId) {
        if (seenNonUsageEventIds.has(eventIdentity.key)) return;
        seenNonUsageEventIds.add(eventIdentity.key);
      } else {
        const countInFile =
          (fileNonUsageCounts.get(eventIdentity.key) ?? 0) + 1;
        fileNonUsageCounts.set(eventIdentity.key, countInFile);
        const alreadyEmitted =
          seenNonUsageEventCounts.get(eventIdentity.key) ?? 0;
        if (countInFile <= alreadyEmitted) return;
        seenNonUsageEventCounts.set(eventIdentity.key, countInFile);
      }
      sessionEvents.push({
        sessionId,
        source: toolId,
        project,
        timestamp,
        role,
      });
    };

    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const message = row.message;
      const timestamp =
        parseTimestamp(row.timestamp) ??
        parseTimestamp(message?.timestamp) ??
        fallbackTimestamp;
      if (!timestamp) continue;
      if (row.type === "message" && message?.role === "user") {
        pushDedupedEvent("user", row, timestamp);
        continue;
      }
      const kind = row.type === "message" ? message?.role : row.type;
      if (
        kind !== "assistant" &&
        kind !== "toolResult" &&
        kind !== "compaction" &&
        kind !== "branch_summary"
      )
        continue;
      const usage = row.type === "message" ? message?.usage : row.usage;
      if (!usage || typeof usage !== "object") {
        if (kind === "assistant") {
          pushDedupedEvent("assistant", row, timestamp);
        }
        continue;
      }

      const inputTokens = getUsageNumber(usage, "input", "inputTokens");
      const rawOutput = getUsageNumber(usage, "output", "outputTokens");
      const cachedTokens = getUsageNumber(
        usage,
        "cacheRead",
        "cacheReadTokens",
        "cache_read",
      );
      const cacheCreationTokens = getUsageNumber(
        usage,
        "cacheWrite",
        "cacheWriteTokens",
        "cache_write",
      );
      const reasoningTokens = Math.min(
        rawOutput,
        getUsageNumber(
          usage,
          "reasoningOutputTokens",
          "thinkingTokens",
          "thoughts",
        ),
      );
      const outputTokens = rawOutput - reasoningTokens;

      if (
        inputTokens === 0 &&
        outputTokens === 0 &&
        cachedTokens === 0 &&
        cacheCreationTokens === 0 &&
        reasoningTokens === 0
      ) {
        if (kind === "assistant") {
          pushDedupedEvent("assistant", row, timestamp);
        }
        continue;
      }

      // 分叉会话会复制 entry；仅按裸 ID 会误丢同 ID 不同时间的真实请求。
      // 无 ID 的旧格式用语义指纹去重，有不同稳定 ID 的相同用量保留两笔。
      const identity = usageIdentity(row, kind, usage, sessionId);
      if (
        seenRequests.has(identity.request) ||
        (identity.hasId ? legacySemantics : seenSemantics).has(
          identity.semantic,
        )
      )
        continue;
      seenRequests.add(identity.request);
      seenSemantics.add(identity.semantic);
      if (!identity.hasId) legacySemantics.add(identity.semantic);
      sessionEvents.push({
        sessionId,
        source: toolId,
        project,
        timestamp,
        role: "assistant",
      });

      const rawDur =
        typeof message?.durationMs === "number" && message.durationMs > 0
          ? message.durationMs
          : typeof message?.duration === "number" && message.duration > 0
            ? message.duration
            : undefined;
      const rawTtft =
        typeof message?.ttft === "number" && message.ttft >= 0
          ? message.ttft
          : undefined;
      const timing = normalizeTiming(rawDur, rawTtft, false);

      const responseModel =
        typeof message?.responseModel === "string" && message.responseModel
          ? message.responseModel
          : typeof message?.model === "string" && message.model
            ? message.model
            : "unknown";

      entries.push({
        sessionId,
        source: toolId,
        model: kind === "assistant" ? responseModel : "unknown",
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
    }
  }

  return {
    buckets: aggregateToBuckets(entries),
    sessions: extractSessions(sessionEvents, entries),
    ...(partial ? { partial: true } : {}),
  };
}

/** Shared Pi JSONL parser; wrappers only choose paths and project fallback. */
export class PiSessionParser implements IParser {
  readonly tool: ToolDefinition;

  constructor(
    tool: ToolDefinition,
    private readonly sources: PiSessionSource[] | (() => PiSessionSource[]),
  ) {
    this.tool = tool;
  }

  private getSources(): PiSessionSource[] {
    return typeof this.sources === "function" ? this.sources() : this.sources;
  }

  listSourceFiles(): string[] {
    return findPiSessionFiles(this.getSources());
  }

  async parse(): Promise<ParseResult> {
    return parsePiSessions(this.tool.id, this.getSources());
  }

  isInstalled(): boolean {
    return this.getSources().some((source) => existsSync(source.directory));
  }
}
