import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import {
  findJsonlFiles,
  readFileSafe,
  trimTrailingSeparators,
} from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  safeTimestamp,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "stepcode";
const TOOL_NAME = "StepCode";
const DEFAULT_AGENT_DIR = join(homedir(), ".stepcode", "agent");
const DEFAULT_SESSIONS_DIR = join(DEFAULT_AGENT_DIR, "sessions");

interface StepCodeUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface StepCodeMessage {
  role?: string;
  timestamp?: string | number;
  model?: string;
  responseModel?: string;
  provider?: string;
  responseId?: string;
  api?: string;
  toolCallId?: string;
  toolName?: string;
  stopReason?: string;
  errorMessage?: string;
  content?: unknown;
  usage?: StepCodeUsage;
}

interface StepCodeEvent {
  type?: string;
  id?: string;
  timestamp?: string | number;
  cwd?: string;
  usage?: StepCodeUsage;
  summary?: unknown;
  message?: StepCodeMessage;
}

interface ParsedUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

export function getStepCodeSessionsDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const sessionDir = env.STEP_CODING_AGENT_SESSION_DIR?.trim();
  if (sessionDir) return sessionDir;

  const agentDir = env.STEP_CODING_AGENT_DIR?.trim();
  return agentDir ? join(agentDir, "sessions") : DEFAULT_SESSIONS_DIR;
}

function normalizeForPrefix(value: string): string {
  return trimTrailingSeparators(value.replace(/\\/g, "/"));
}

function hasWindowsDrivePrefix(value: string): boolean {
  return /^[A-Za-z]:(?:\/|$)/.test(value);
}

export function extractStepCodeProjectFromCwd(cwd: string): string {
  return extractProjectLeaf(cwd);
}

export function extractStepCodeProjectFromDir(
  filePath: string,
  sessionsDir = DEFAULT_SESSIONS_DIR,
): string {
  const normalizedFilePath = normalizeForPrefix(filePath);
  const normalizedSessionsDir = normalizeForPrefix(sessionsDir);
  const prefix = `${normalizedSessionsDir}/`;

  const matchesPrefix =
    hasWindowsDrivePrefix(normalizedFilePath) &&
    hasWindowsDrivePrefix(normalizedSessionsDir)
      ? normalizedFilePath.slice(0, prefix.length).toLowerCase() ===
        prefix.toLowerCase()
      : normalizedFilePath.startsWith(prefix);
  if (!matchesPrefix) return "unknown";

  const segments = normalizedFilePath
    .slice(prefix.length)
    .split("/")
    .filter(Boolean);
  if (segments.length <= 1) return "unknown";

  const firstSegment = segments[0];

  try {
    const decoded = decodeURIComponent(firstSegment);
    if (decoded.includes("/") || decoded.includes("\\")) {
      return extractProjectLeaf(decoded);
    }
  } catch {
    // StepCode 默认目录使用编码后的 cwd，无法解码时回退到 slug。
  }

  return firstSegment.split("-").filter(Boolean).pop() || "unknown";
}

function tokenCount(value: unknown): number | null {
  if (typeof value !== "number") return null;
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseUsage(value: unknown): ParsedUsage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const usage = value as Record<string, unknown>;
  const counts = [
    tokenCount(usage.input == null ? 0 : usage.input),
    tokenCount(usage.output == null ? 0 : usage.output),
    tokenCount(usage.cacheRead == null ? 0 : usage.cacheRead),
    tokenCount(usage.cacheWrite == null ? 0 : usage.cacheWrite),
  ];
  if (counts.some((count) => count === null)) return null;

  return {
    inputTokens: counts[0] ?? 0,
    outputTokens: counts[1] ?? 0,
    cachedTokens: counts[2] ?? 0,
    cacheCreationTokens: counts[3] ?? 0,
  };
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
  row: StepCodeEvent,
  kind: string,
  usage: StepCodeUsage,
  sessionId: string,
) {
  const message = row.message;
  const rowId = typeof row.id === "string" && row.id.length > 0 ? row.id : null;
  const hasRowTimestamp =
    row.timestamp !== undefined || message?.timestamp !== undefined;
  const semantic = createHash("sha256")
    .update(
      canonicalJson({
        kind,
        ...(!hasRowTimestamp ? { sessionId } : {}),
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
      ? hasRowTimestamp
        ? JSON.stringify([kind, rowId, row.timestamp, message?.timestamp])
        : JSON.stringify([kind, rowId, sessionId])
      : semantic,
    hasId: rowId !== null,
  };
}

function nonUsageEventKey(
  sessionId: string,
  role: "user" | "assistant",
  row: StepCodeEvent,
  timestamp: Date,
): { key: string; hasId: boolean } {
  const rowId = typeof row.id === "string" && row.id.length > 0 ? row.id : null;
  const hasRowTimestamp =
    row.timestamp !== undefined || row.message?.timestamp !== undefined;
  if (rowId) {
    return {
      key: hasRowTimestamp
        ? JSON.stringify([
            role,
            "id",
            rowId,
            row.timestamp,
            row.message?.timestamp,
          ])
        : JSON.stringify([sessionId, role, "id", rowId]),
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

function parseJsonl(content: string): {
  rows: StepCodeEvent[];
  partial: boolean;
} {
  const rows: StepCodeEvent[] = [];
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
    rows.push(parsed as StepCodeEvent);
  }

  return { rows, partial };
}

export class StepCodeParser implements IParser {
  readonly tool: ToolDefinition;

  constructor(private readonly sessionsDir = getStepCodeSessionsDir()) {
    this.tool = { id: TOOL_ID, name: TOOL_NAME, dataDir: sessionsDir };
  }

  async parse(): Promise<ParseResult> {
    const sessionFiles = findJsonlFiles(this.sessionsDir).sort();
    if (sessionFiles.length === 0) return { buckets: [], sessions: [] };

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const seenRequests = new Set<string>();
    const seenSemantics = new Set<string>();
    const legacySemantics = new Set<string>();
    const seenNonUsageEventIds = new Set<string>();
    const seenNonUsageEventCounts = new Map<string, number>();
    let partial = false;

    for (const filePath of sessionFiles) {
      const content = readFileSafe(filePath);
      if (content === null) {
        if (existsSync(filePath)) partial = true;
        continue;
      }

      const parsed = parseJsonl(content);
      partial ||= parsed.partial;
      const rows = parsed.rows;
      if (rows.length === 0) continue;

      let sessionId = filePath;
      let project = extractStepCodeProjectFromDir(filePath, this.sessionsDir);
      let sessionTimestamp: Date | null = null;

      for (const row of rows) {
        if (row.type !== "session") continue;
        if (typeof row.id === "string" && row.id.trim()) sessionId = row.id;
        if (typeof row.cwd === "string" && row.cwd.trim()) {
          project = extractStepCodeProjectFromCwd(row.cwd);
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
        row: StepCodeEvent,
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
          source: TOOL_ID,
          project,
          timestamp,
          role,
        });
      };

      for (const row of rows) {
        const message = row.message;
        const timestamp =
          (row.type === "message"
            ? parseTimestamp(message?.timestamp)
            : null) ??
          parseTimestamp(row.timestamp) ??
          fallbackTimestamp;

        if (row.type === "message" && message?.role === "user") {
          if (!timestamp) {
            partial = true;
            continue;
          }
          pushDedupedEvent("user", row, timestamp);
          continue;
        }

        const kind = row.type === "message" ? message?.role : row.type;
        if (
          kind !== "assistant" &&
          kind !== "toolResult" &&
          kind !== "compaction" &&
          kind !== "branch_summary"
        ) {
          continue;
        }

        const rawUsage = row.type === "message" ? message?.usage : row.usage;
        if (rawUsage === undefined) {
          if (kind === "assistant" && timestamp) {
            pushDedupedEvent("assistant", row, timestamp);
          }
          continue;
        }

        const usage = parseUsage(rawUsage);
        if (!usage) {
          partial = true;
          if (kind === "assistant" && timestamp) {
            pushDedupedEvent("assistant", row, timestamp);
          }
          continue;
        }

        if (
          usage.inputTokens === 0 &&
          usage.outputTokens === 0 &&
          usage.cachedTokens === 0 &&
          usage.cacheCreationTokens === 0
        ) {
          if (kind === "assistant" && timestamp) {
            pushDedupedEvent("assistant", row, timestamp);
          }
          continue;
        }

        if (!timestamp) {
          partial = true;
          continue;
        }

        // 分叉会话会复制 entry；仅按裸 ID 会误丢同 ID 不同时间的真实请求。
        const identity = usageIdentity(row, kind, rawUsage, sessionId);
        if (
          seenRequests.has(identity.request) ||
          (identity.hasId ? legacySemantics : seenSemantics).has(
            identity.semantic,
          )
        ) {
          continue;
        }
        seenRequests.add(identity.request);
        seenSemantics.add(identity.semantic);
        if (!identity.hasId) legacySemantics.add(identity.semantic);

        sessionEvents.push({
          sessionId,
          source: TOOL_ID,
          project,
          timestamp,
          role: "assistant",
        });
        entries.push({
          sessionId,
          source: TOOL_ID,
          model:
            kind === "assistant"
              ? message?.responseModel || message?.model || "unknown"
              : "unknown",
          project,
          timestamp,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: 0,
          cachedTokens: usage.cachedTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
        });
      }
    }

    const result: ParseResult = {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
    if (partial) result.partial = true;
    return result;
  }

  listSourceFiles(): string[] {
    return findJsonlFiles(this.sessionsDir).sort();
  }

  isInstalled(): boolean {
    return existsSync(this.sessionsDir);
  }
}

registerParser(new StepCodeParser());
