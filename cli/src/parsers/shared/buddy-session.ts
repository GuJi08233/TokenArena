import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { aggregateToBuckets } from "../../domain/aggregator";
import { extractSessions } from "../../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../../domain/types";
import { findJsonlFiles, readFileSafe } from "../../infrastructure/fs/utils";
import type { IParser, ToolDefinition } from "../types";

type JsonRecord = Record<string, unknown>;

export type BuddySessionMode = "workbuddy" | "codebuddy";

export interface BuddySessionParserOptions {
  id: string;
  name: string;
  projectsDir: string;
  mode: BuddySessionMode;
}

export interface BuddySessionFile {
  filePath: string;
  parentSessionId?: string;
}

export interface BuddyTokenCounts {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

const CUSTOM_LOCAL_PREFIX = "custom-local:";
const NON_TRANSCRIPT_DIRS = new Set(["tool-results"]);

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function tokenCount(value: unknown): number {
  if (typeof value === "string") {
    if (!value.trim()) return 0;
    value = Number(value);
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

function firstTokenCount(...values: unknown[]): number {
  for (const value of values) {
    if (value === undefined || value === null) continue;
    const count = tokenCount(value);
    if (count > 0) return count;
  }
  return 0;
}

function detailCount(value: unknown, key: string): number {
  if (value === undefined || value === null) return 0;
  const entries = Array.isArray(value) ? value : [value];
  return entries.reduce((sum, entry) => {
    const detail = asRecord(entry);
    return sum + (detail ? tokenCount(detail[key]) : 0);
  }, 0);
}

function parseTimestamp(value: unknown): Date | null {
  let candidate = value;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    candidate = Number.isFinite(numeric) ? numeric : trimmed;
  }
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) return null;
  const timestamp = new Date(
    Math.abs(candidate) < 1e12 ? candidate * 1000 : candidate,
  );
  return Number.isNaN(timestamp.getTime()) ? null : timestamp;
}

function pathLeaf(value: string): string {
  return (
    value.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "unknown"
  );
}

export function stripCustomLocalPrefix(model: string): string {
  const trimmed = model.trim();
  if (!trimmed.startsWith(CUSTOM_LOCAL_PREFIX)) return trimmed;
  const stripped = trimmed.slice(CUSTOM_LOCAL_PREFIX.length).trim();
  return stripped || trimmed;
}

export function resolveBuddyProjectsDir(
  configDir: string | undefined,
  defaultConfigDir: string,
): string {
  const configured = configDir?.trim() || defaultConfigDir;
  let expanded = configured;
  if (configured === "~") {
    expanded = homedir();
  } else if (/^~[\\/]/.test(configured)) {
    expanded = join(homedir(), configured.slice(2));
  }
  return join(expanded, "projects");
}

/**
 * WorkBuddy, WorkBuddy AI and CodeBuddy share the same event envelope. Usage is
 * OpenAI-style: prompt/input already includes cache reads, and completion/output
 * already includes thinking. TokenArena stores fresh input and keeps the other
 * four token classes disjoint, so cache and reasoning are split out here.
 */
export function parseBuddyUsage(
  providerData: JsonRecord,
  mode: BuddySessionMode,
  recordType?: unknown,
  recordRole?: unknown,
): BuddyTokenCounts | null {
  if (recordRole === "user") return null;
  if (
    mode === "codebuddy" &&
    recordType !== "function_call" &&
    !(recordType === "message" && recordRole === "assistant")
  ) {
    return null;
  }

  const raw = asRecord(providerData.rawUsage);
  if (raw) {
    const prompt = tokenCount(raw.prompt_tokens);
    const completion = tokenCount(raw.completion_tokens);
    const cacheRead = Math.max(
      tokenCount(raw.prompt_cache_hit_tokens),
      tokenCount(raw.cache_read_input_tokens),
      tokenCount(raw.cached_tokens),
      tokenCount(asRecord(raw.prompt_tokens_details)?.cached_tokens),
    );
    const cacheWrite = Math.max(
      tokenCount(raw.prompt_cache_write_tokens),
      tokenCount(raw.cache_creation_input_tokens),
    );
    const reasoning = Math.min(
      completion,
      Math.max(
        tokenCount(raw.completion_thinking_tokens),
        tokenCount(asRecord(raw.completion_tokens_details)?.reasoning_tokens),
      ),
    );

    return {
      inputTokens: Math.max(0, prompt - cacheRead - cacheWrite),
      outputTokens: completion - reasoning,
      reasoningTokens: reasoning,
      cachedTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
    };
  }

  const usage = asRecord(providerData.usage);
  if (!usage) return null;

  const input = firstTokenCount(usage.inputTokens, usage.input_tokens);
  const completion = firstTokenCount(usage.outputTokens, usage.output_tokens);
  const cacheRead = Math.max(
    detailCount(usage.inputTokensDetails, "cached_tokens") +
      detailCount(usage.input_tokens_details, "cached_tokens"),
    tokenCount(usage.cacheReadTokens),
    tokenCount(usage.cache_read_input_tokens),
    tokenCount(usage.cachedTokens),
  );
  const cacheWrite = Math.max(
    tokenCount(usage.cacheCreationTokens),
    tokenCount(usage.cache_creation_input_tokens),
    tokenCount(usage.cacheWriteTokens),
  );
  const reasoning = Math.min(
    completion,
    Math.max(
      detailCount(usage.outputTokensDetails, "reasoning_tokens") +
        detailCount(usage.output_tokens_details, "reasoning_tokens"),
      tokenCount(usage.reasoningTokens),
    ),
  );

  return {
    inputTokens: Math.max(0, input - cacheRead - cacheWrite),
    outputTokens: completion - reasoning,
    reasoningTokens: reasoning,
    cachedTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
  };
}

/** Every JSONL transcript parse() reads, paired with its parent session. */
export function findBuddySessionFiles(projectsDir: string): BuddySessionFile[] {
  return findJsonlFiles(projectsDir)
    .sort()
    .flatMap((filePath) => {
      const parts = relative(projectsDir, filePath).split(/[\\/]/);
      if (parts.some((part) => NON_TRANSCRIPT_DIRS.has(part))) return [];
      const subagentsIndex = parts.lastIndexOf("subagents");
      const parentSessionId =
        subagentsIndex > 0 ? parts[subagentsIndex - 1] : undefined;
      return [{ filePath, ...(parentSessionId ? { parentSessionId } : {}) }];
    });
}

function parseRecords(content: string): {
  records: JsonRecord[];
  partial: boolean;
} {
  const records: JsonRecord[] = [];
  let partial = false;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = asRecord(JSON.parse(trimmed));
      if (!record) {
        partial = true;
        continue;
      }
      records.push(record);
    } catch {
      partial = true;
    }
  }
  return { records, partial };
}

function projectForFile(
  filePath: string,
  projectsDir: string,
  records: JsonRecord[],
): string {
  for (const record of records) {
    const cwd = asText(record.cwd);
    if (cwd) return pathLeaf(cwd);
  }
  const firstSegment = relative(projectsDir, filePath).split(/[\\/]/)[0];
  if (!firstSegment) return "unknown";
  return firstSegment.split("-").filter(Boolean).pop() || firstSegment;
}

function providerModel(
  providerData: JsonRecord,
  mode: BuddySessionMode,
): string | null {
  const preferred =
    mode === "codebuddy" ? providerData.requestModelId : providerData.model;
  const fallback =
    mode === "codebuddy" ? providerData.model : providerData.requestModelId;
  const model = asText(preferred) ?? asText(fallback);
  return model ? stripCustomLocalPrefix(model) : null;
}

function stepSequence(value: unknown): number | null {
  if (typeof value === "string" && !value.trim()) return null;
  const sequence = Number(value);
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null;
}

function requestKeys(
  record: JsonRecord,
  providerData: JsonRecord,
  sessionId: string,
  mode: BuddySessionMode,
): string[] {
  const eventId = asText(record.id);
  const messageId = asText(providerData.messageId);

  if (mode === "codebuddy") {
    const step = stepSequence(providerData.stepSeq);
    if (messageId && step !== null) {
      return [JSON.stringify(["step", sessionId, messageId, step])];
    }
    return eventId ? [JSON.stringify(["event", sessionId, eventId])] : [];
  }

  const keys: string[] = [];
  if (eventId) keys.push(JSON.stringify(["event", sessionId, eventId]));
  if (messageId) {
    keys.push(JSON.stringify(["message", sessionId, messageId]));
  }
  return keys;
}

function hasTokens(usage: BuddyTokenCounts): boolean {
  return (
    usage.inputTokens +
      usage.outputTokens +
      usage.reasoningTokens +
      usage.cachedTokens +
      usage.cacheCreationTokens >
    0
  );
}

export class BuddySessionParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly projectsDir: string;
  private readonly mode: BuddySessionMode;

  constructor(options: BuddySessionParserOptions) {
    this.projectsDir = options.projectsDir;
    this.mode = options.mode;
    this.tool = {
      id: options.id,
      name: options.name,
      dataDir: options.projectsDir,
    };
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const requestIndexes = new Map<string, number>();
    let partial = false;

    for (const { filePath, parentSessionId } of findBuddySessionFiles(
      this.projectsDir,
    )) {
      const content = readFileSafe(filePath);
      if (content === null) {
        if (existsSync(filePath)) partial = true;
        continue;
      }

      const parsed = parseRecords(content);
      partial ||= parsed.partial;
      const records = parsed.records;
      if (records.length === 0) continue;

      const fileSessionId = basename(filePath, ".jsonl");
      const recordSessionId = records
        .map((record) => asText(record.sessionId))
        .find((value): value is string => Boolean(value));
      const sessionId = parentSessionId ?? recordSessionId ?? fileSessionId;
      const project = projectForFile(filePath, this.projectsDir, records);
      let currentModel = "unknown";

      for (const record of records) {
        const timestamp = parseTimestamp(record.timestamp);
        const providerData = asRecord(record.providerData);
        if (providerData) {
          currentModel = providerModel(providerData, this.mode) ?? currentModel;
        }

        const isUserMessage =
          record.type === "message" && record.role === "user";
        if (isUserMessage) {
          if (
            !parentSessionId &&
            providerData?.isMeta !== true &&
            timestamp !== null
          ) {
            sessionEvents.push({
              sessionId,
              source: this.tool.id,
              project,
              timestamp,
              role: "user",
            });
          }
          continue;
        }

        const isAssistantMessage =
          record.type === "message" && record.role === "assistant";
        const usage = providerData
          ? parseBuddyUsage(providerData, this.mode, record.type, record.role)
          : null;

        if (!usage) {
          if (isAssistantMessage && timestamp) {
            sessionEvents.push({
              sessionId,
              source: this.tool.id,
              project,
              timestamp,
              role: "assistant",
            });
          }
          continue;
        }

        const nonzero = hasTokens(usage);
        const requestSessionId = asText(record.sessionId) ?? sessionId;
        const keys = nonzero
          ? requestKeys(record, providerData ?? {}, requestSessionId, this.mode)
          : [];
        const existingIndex = keys
          .map((key) => requestIndexes.get(key))
          .find((index): index is number => index !== undefined);
        if (existingIndex !== undefined) {
          if (this.mode === "workbuddy" && timestamp) {
            const previous = entries[existingIndex];
            const nextTotal =
              usage.inputTokens +
              usage.outputTokens +
              usage.reasoningTokens +
              usage.cachedTokens +
              usage.cacheCreationTokens;
            const previousTotal =
              previous.inputTokens +
              previous.outputTokens +
              previous.reasoningTokens +
              previous.cachedTokens +
              (previous.cacheCreationTokens ?? 0);
            if (
              nextTotal > previousTotal ||
              (nextTotal === previousTotal && timestamp > previous.timestamp)
            ) {
              entries[existingIndex] = {
                sessionId,
                source: this.tool.id,
                model: currentModel,
                project,
                timestamp,
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                reasoningTokens: usage.reasoningTokens,
                cachedTokens: usage.cachedTokens,
                cacheCreationTokens: usage.cacheCreationTokens,
              };
            }
            for (const key of keys) requestIndexes.set(key, existingIndex);
          }
          continue;
        }

        if (timestamp && (isAssistantMessage || nonzero)) {
          sessionEvents.push({
            sessionId,
            source: this.tool.id,
            project,
            timestamp,
            role: "assistant",
          });
        }
        if (!nonzero) continue;
        if (!timestamp) {
          partial = true;
          continue;
        }

        const entryIndex = entries.length;
        entries.push({
          sessionId,
          source: this.tool.id,
          model: currentModel,
          project,
          timestamp,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          reasoningTokens: usage.reasoningTokens,
          cachedTokens: usage.cachedTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
        });
        for (const key of keys) requestIndexes.set(key, entryIndex);
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
      ...(partial ? { partial: true } : {}),
    };
  }

  listSourceFiles(): string[] {
    return findBuddySessionFiles(this.projectsDir).map(
      ({ filePath }) => filePath,
    );
  }

  isInstalled(): boolean {
    return existsSync(this.projectsDir);
  }
}
