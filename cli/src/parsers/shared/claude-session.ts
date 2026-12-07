import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { aggregateToBuckets } from "../../domain/aggregator";
import { extractSessions } from "../../domain/session-extractor";
import { hasInvalidTokenCounts } from "../../domain/token-usage";
import { isHumanPromptRecord } from "../../domain/transcript-roles";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../../domain/types";
import {
  extractSessionId,
  findJsonlFiles,
  readFileSafe,
  trimTrailingSeparators,
} from "../../infrastructure/fs/utils";
import { computeFileFingerprint } from "../../services/parse-cache";
import type { FileParseCache, IParser, ToolDefinition } from "../types";
import { normalizeTiming } from "./antigravity-meta";

export const CLAUDE_DESKTOP_ENTRYPOINTS: ReadonlySet<string> = new Set([
  "claude-desktop",
  "claude-desktop-3p",
]);

export type ClaudeEntrypointMode = "all" | "desktop-only" | "exclude-desktop";

export type ClaudeProjectSessionPolicy = "file" | "matching-record";

export interface ClaudeSessionRoot {
  directory: string;
  /** Defaults to the parser-wide mode. Cowork roots normally accept all rows. */
  entrypointMode?: ClaudeEntrypointMode;
  foldSubagents?: boolean;
  /** Namespaces anonymous-row identities for independent nested stores. */
  identityPrefix?: string;
  projectSessionPolicy?: ClaudeProjectSessionPolicy;
}

export type ClaudeSessionRootInput = string | ClaudeSessionRoot;

export interface ClaudeSessionParserOptions {
  roots: () => ClaudeSessionRootInput[];
  entrypointMode?: ClaudeEntrypointMode;
  foldSubagents?: boolean;
  projectSessionPolicy?: ClaudeProjectSessionPolicy;
}

type JsonRecord = Record<string, unknown>;

type UsageSnapshot = {
  entry: TokenUsageEntry;
  completed: boolean;
  order: number;
};

type ScanDirectory = "projects" | "transcripts" | "sessions";

interface ResolvedRoot {
  directory: string;
  entrypointMode: ClaudeEntrypointMode;
  foldSubagents: boolean;
  identityPrefix: string;
  projectSessionPolicy: ClaudeProjectSessionPolicy;
}

interface SourceFile {
  filePath: string;
  directory: ScanDirectory;
  project: string;
  sessionId: string;
  isSubagent: boolean;
  fileIdentity: string;
  includeUsage: boolean;
  entrypointMode: ClaudeEntrypointMode;
  projectSessionPolicy: ClaudeProjectSessionPolicy;
}

/** Standard Claude Code roots, including the existing config-dir override. */
export function getClaudeRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string[] {
  const roots = [join(home, ".claude")];

  const cfg = env.CLAUDE_CONFIG_DIR?.trim();
  if (cfg) {
    let custom = cfg;
    if (custom === "~") {
      custom = home;
    } else if (custom.startsWith("~/") || custom.startsWith("~\\")) {
      custom = join(home, custom.slice(2));
    }
    custom = trimTrailingSeparators(custom, "/\\") || custom;
    roots.push(custom);
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const root of roots) {
    let key = root;
    if (existsSync(root)) {
      try {
        key = realpathSync(root);
      } catch {
        // dir may not exist yet
      }
    }
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(root);
  }
  return unique;
}

function projectRelativePath(
  filePath: string,
  projectsDir: string,
): string | null {
  const prefix = projectsDir + sep;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : null;
}

function extractProject(filePath: string, projectsDir: string): string {
  const relative = projectRelativePath(filePath, projectsDir);
  if (!relative) return "unknown";
  const firstSegment = relative.split(sep)[0];
  if (!firstSegment) return "unknown";
  const parts = firstSegment.split("-").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "unknown";
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function getIdentifier(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function tokenCount(value: unknown): number {
  if (value == null) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Number.NaN;
}

function selectSnapshot(
  current: UsageSnapshot | undefined,
  candidate: UsageSnapshot,
): UsageSnapshot {
  if (!current) return candidate;

  // 同一请求的 usage 是累计快照，完整响应优先，其次取输出最多的快照。
  const replace =
    candidate.completed !== current.completed
      ? candidate.completed
      : candidate.entry.outputTokens !== current.entry.outputTokens
        ? candidate.entry.outputTokens > current.entry.outputTokens
        : candidate.entry.timestamp > current.entry.timestamp;
  const selected = replace ? candidate : current;
  const owner = current.order < candidate.order ? current : candidate;

  // 跨文件副本只补全用量，不把请求迁移到最后扫描到的副本会话。
  return {
    ...selected,
    order: owner.order,
    entry: {
      ...selected.entry,
      sessionId: owner.entry.sessionId,
      project: owner.entry.project,
    },
  };
}

function acceptsRecord(
  record: JsonRecord,
  mode: ClaudeEntrypointMode,
): boolean {
  if (mode === "all") return true;
  const isDesktop =
    typeof record.entrypoint === "string" &&
    CLAUDE_DESKTOP_ENTRYPOINTS.has(record.entrypoint);
  return mode === "desktop-only" ? isDesktop : !isDesktop;
}

function resolveRoot(
  input: ClaudeSessionRootInput,
  options: ClaudeSessionParserOptions,
): ResolvedRoot {
  const root = typeof input === "string" ? { directory: input } : input;
  return {
    directory: root.directory,
    entrypointMode: root.entrypointMode ?? options.entrypointMode ?? "all",
    foldSubagents: root.foldSubagents ?? options.foldSubagents ?? false,
    identityPrefix: root.identityPrefix ?? "",
    projectSessionPolicy:
      root.projectSessionPolicy ?? options.projectSessionPolicy ?? "file",
  };
}

function parentSessionIdForFile(
  filePath: string,
  scanDir: string,
  directory: ScanDirectory,
): string | undefined {
  const relative = projectRelativePath(filePath, scanDir);
  if (!relative) return undefined;
  const parts = relative.split(/[\\/]/);
  const subagentsIndex = parts.lastIndexOf("subagents");
  const minimumIndex = directory === "projects" ? 2 : 1;
  if (subagentsIndex < minimumIndex) return undefined;
  return parts[subagentsIndex - 1] || undefined;
}

/**
 * Every JSONL file the shared parser can read, in parse order.
 *
 * `parse()` and `listSourceFiles()` use this same discovery pass so cache
 * fingerprints cannot omit an input that parsing later reads.
 */
function discoverSourceFiles(
  options: ClaudeSessionParserOptions,
): SourceFile[] {
  const roots = options.roots().map((root) => resolveRoot(root, options));
  const files: SourceFile[] = [];

  const addFiles = (root: ResolvedRoot, directory: ScanDirectory) => {
    const scanDir = join(root.directory, directory);
    for (const filePath of findJsonlFiles(scanDir)) {
      const relative = projectRelativePath(filePath, scanDir) ?? filePath;
      const parentSessionId = root.foldSubagents
        ? parentSessionIdForFile(filePath, scanDir, directory)
        : undefined;
      const sessionId = parentSessionId ?? extractSessionId(filePath);
      files.push({
        filePath,
        directory,
        project:
          directory === "projects"
            ? extractProject(filePath, scanDir)
            : "unknown",
        sessionId,
        isSubagent: parentSessionId !== undefined,
        fileIdentity: join(root.identityPrefix, directory, relative),
        includeUsage: directory === "projects",
        entrypointMode: root.entrypointMode,
        projectSessionPolicy: root.projectSessionPolicy,
      });
    }
  };

  // Preserve Claude Code's existing ordering: all project stores first, then
  // transcript/session stores. This also lets project files suppress duplicate
  // timing-only copies before the second pass starts.
  for (const root of roots) addFiles(root, "projects");
  for (const root of roots) {
    addFiles(root, "transcripts");
    addFiles(root, "sessions");
  }

  return files;
}

interface CachedClaudeEvent {
  eventKey: string;
  sessionId: string;
  project: string;
  timestampMs: number;
  role: "user" | "assistant";
}

interface CachedClaudeSnapshot {
  messageKey: string;
  requestId: string;
  eventKey: string;
  completed: boolean;
  sessionId: string;
  model: string;
  project: string;
  timestampMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  durationMs?: number;
  ttftMs?: number;
  timingEstimated?: boolean;
}

interface ClaudeChainNode {
  parentUuid: string | null;
  timestampMs: number;
  isAttachment: boolean;
}

interface ClaudeMessageTiming {
  firstParent: string | null;
  requestRef: string | null;
  startsAtFirstBlock: boolean;
  firstOutputMs: number | null;
  endMs: number;
}

const MAX_CLAUDE_CHAIN_HOPS = 32;

function resolveClaudeStartMs(
  chainNodes: ReadonlyMap<string, ClaudeChainNode>,
  apiRequests: ReadonlyMap<string, number>,
  timing: ClaudeMessageTiming,
): number | null {
  let chainStart: number | null = null;
  let cursor = timing.firstParent;
  for (let hop = 0; hop < MAX_CLAUDE_CHAIN_HOPS && cursor; hop++) {
    const node = chainNodes.get(cursor);
    if (!node) break;
    if (!node.isAttachment) {
      chainStart = node.timestampMs;
      break;
    }
    cursor = node.parentUuid;
  }
  const sentMs = timing.requestRef
    ? (apiRequests.get(timing.requestRef) ?? null)
    : null;
  if (chainStart !== null && sentMs !== null) {
    return Math.max(chainStart, sentMs);
  }
  return chainStart ?? sentMs;
}

function thinkingBlockStartMs(
  record: JsonRecord,
  message: JsonRecord,
  blockEndMs: number,
): number | null {
  const duration = record.thinkingDurationMs;
  if (
    typeof duration !== "number" ||
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    return null;
  }
  const content = message.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const firstBlock = asRecord(content[0]);
  if (firstBlock?.type !== "thinking") return null;
  return blockEndMs - duration;
}

interface CachedClaudeFileData {
  hasMatchingProjectRecord: boolean;
  events: CachedClaudeEvent[];
  snapshots: CachedClaudeSnapshot[];
}

interface ScannedClaudeFileResult {
  data: CachedClaudeFileData | null;
  partial: boolean;
}

function scanClaudeFile(
  file: SourceFile,
  toolId: string,
): ScannedClaudeFileResult {
  const rawContent = readFileSafe(file.filePath);
  if (rawContent === null) {
    return { data: null, partial: existsSync(file.filePath) };
  }
  const content = rawContent.startsWith("\uFEFF")
    ? rawContent.slice(1)
    : rawContent;
  if (!content) {
    return {
      data: {
        hasMatchingProjectRecord: false,
        events: [],
        snapshots: [],
      },
      partial: false,
    };
  }

  // In desktop-only mode, files without any desktop entrypoint marker cannot
  // yield any accepted records. Skip splitting/parsing the entire file.
  if (
    file.entrypointMode === "desktop-only" &&
    !content.includes("claude-desktop") &&
    !content.includes("\\u00")
  ) {
    return {
      data: {
        hasMatchingProjectRecord: false,
        events: [],
        snapshots: [],
      },
      partial: false,
    };
  }

  const sessionId = file.sessionId;
  let hasMatchingProjectRecord = false;
  let partial = false;
  const fileEvents = new Map<string, CachedClaudeEvent>();
  const fileSnapshots = new Map<
    string,
    { snapshot: UsageSnapshot; eventKey: string }
  >();
  const chainNodes = new Map<string, ClaudeChainNode>();
  const apiRequests = new Map<string, number>();
  const messageTimings = new Map<string, ClaudeMessageTiming>();
  let localOrder = 0;

  let start = 0;
  let lineIndex = 0;
  const contentLength = content.length;

  while (start <= contentLength) {
    const newlineIndex = content.indexOf("\n", start);
    const end = newlineIndex === -1 ? contentLength : newlineIndex;
    const line = content.slice(start, end);
    const currentLineIndex = lineIndex++;
    start = newlineIndex === -1 ? contentLength + 1 : newlineIndex + 1;

    const trimmed = line.trim();
    if (!trimmed) continue;

    // A valid JSONL record must be a JSON object; catch truncated/malformed
    // lines before any keyword pre-filter can skip them.
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
      partial = true;
      continue;
    }

    // Fast-path pre-filter before full JSON.parse to skip non-matching lines
    // (e.g. huge progress/system/tool-output lines in non-desktop files).
    if (
      file.entrypointMode === "desktop-only" &&
      !trimmed.includes("claude-desktop") &&
      !trimmed.includes("\\u00")
    ) {
      continue;
    }
    if (
      file.projectSessionPolicy === "file" &&
      trimmed.includes('"type":') &&
      !trimmed.includes('"assistant"') &&
      !trimmed.includes('"user"') &&
      !trimmed.includes('"tool_use"') &&
      !trimmed.includes('"tool_result"') &&
      !trimmed.includes('"api-request"') &&
      !trimmed.includes('"attachment"') &&
      !trimmed.includes('"system"') &&
      !trimmed.includes("\\u00")
    ) {
      continue;
    }

    try {
      const record = asRecord(JSON.parse(trimmed));
      if (!record) {
        partial = true;
        continue;
      }
      if (!acceptsRecord(record, file.entrypointMode)) {
        continue;
      }
      if (
        file.includeUsage &&
        !file.isSubagent &&
        file.projectSessionPolicy === "matching-record"
      ) {
        hasMatchingProjectRecord = true;
      }
      if (
        typeof record.timestamp !== "string" &&
        typeof record.timestamp !== "number"
      ) {
        continue;
      }
      const timestamp = new Date(record.timestamp);
      const timestampMs = timestamp.getTime();
      if (Number.isNaN(timestampMs)) continue;

      const message = asRecord(record.message);
      const messageId = getIdentifier(message?.id);
      const requestId =
        getIdentifier(record.requestId) ??
        getIdentifier(record.request_id) ??
        "";
      const uuid = getIdentifier(record.uuid);
      const parentUuid = getIdentifier(record.parentUuid);
      if (uuid) {
        chainNodes.set(uuid, {
          parentUuid,
          timestampMs,
          isAttachment: record.type === "attachment",
        });
      }
      if (record.type === "api-request") {
        const apiReqId = getIdentifier(record.id);
        if (apiReqId) {
          apiRequests.set(apiReqId, timestampMs);
        }
        continue;
      }
      // 无 ID 的旧记录用文件相对位置和内容识别副本，保留同文件内独立的相同行。
      const anonymousId =
        uuid || messageId
          ? ""
          : createHash("sha256")
              .update(
                JSON.stringify([file.fileIdentity, currentLineIndex, line]),
              )
              .digest("hex");
      const eventKey = uuid
        ? JSON.stringify(["uuid", uuid])
        : messageId
          ? JSON.stringify([
              "message",
              messageId,
              requestId,
              record.type,
              record.timestamp,
            ])
          : JSON.stringify(["anonymous", anonymousId]);

      if (
        !fileEvents.has(eventKey) &&
        (record.type === "user" ||
          record.type === "assistant" ||
          record.type === "tool_use" ||
          record.type === "tool_result")
      ) {
        fileEvents.set(eventKey, {
          eventKey,
          sessionId,
          project: file.project,
          timestampMs,
          role: isHumanPromptRecord(record) ? "user" : "assistant",
        });
      }

      if (!file.includeUsage || record.type !== "assistant" || !message) {
        continue;
      }
      const usage = asRecord(message.usage);
      if (!usage) continue;
      const cacheCreation = asRecord(usage.cache_creation);
      // TTL 明细是合计的拆分，仅在缺失合计时回退，不能重复相加。
      const cacheCreationTokens = tokenCount(
        usage.cache_creation_input_tokens ??
          tokenCount(cacheCreation?.ephemeral_5m_input_tokens) +
            tokenCount(cacheCreation?.ephemeral_1h_input_tokens),
      );
      const event = fileEvents.get(eventKey);
      const entry: TokenUsageEntry = {
        sessionId: event?.sessionId ?? sessionId,
        source: toolId,
        model: getIdentifier(message.model) ?? "unknown",
        project: event?.project ?? file.project,
        timestamp,
        inputTokens: tokenCount(usage.input_tokens),
        outputTokens: tokenCount(usage.output_tokens),
        reasoningTokens: 0,
        cachedTokens: tokenCount(usage.cache_read_input_tokens),
        cacheCreationTokens,
      };
      if (
        hasInvalidTokenCounts(entry) ||
        entry.inputTokens +
          entry.outputTokens +
          entry.cachedTokens +
          cacheCreationTokens ===
          0
      ) {
        continue;
      }

      const messageKey = messageId
        ? JSON.stringify(["message", messageId])
        : uuid
          ? JSON.stringify(["uuid", uuid])
          : JSON.stringify(["anonymous", anonymousId]);
      const pairKey = `${messageKey}\u0000${requestId}`;

      const existingTiming = messageTimings.get(pairKey);
      if (existingTiming) {
        if (timestampMs > existingTiming.endMs) {
          existingTiming.endMs = timestampMs;
        }
      } else {
        const apiBlockIndex = record.apiBlockIndex;
        const startsAtFirstBlock =
          apiBlockIndex === undefined || apiBlockIndex === 0;
        messageTimings.set(pairKey, {
          firstParent: parentUuid,
          requestRef: getIdentifier(record.requestRef),
          startsAtFirstBlock,
          firstOutputMs: startsAtFirstBlock
            ? thinkingBlockStartMs(record, message, timestampMs)
            : null,
          endMs: timestampMs,
        });
      }

      const existingPair = fileSnapshots.get(pairKey);
      const nextSnapshot = selectSnapshot(existingPair?.snapshot, {
        entry,
        completed: getIdentifier(message.stop_reason) !== null,
        order: localOrder++,
      });
      fileSnapshots.set(pairKey, {
        snapshot: nextSnapshot,
        eventKey: existingPair?.eventKey ?? eventKey,
      });
    } catch {
      // 单行损坏不阻断其余会话记录，但标记 partial 避免覆盖云端快照或写入缓存。
      partial = true;
    }
  }

  const snapshots: CachedClaudeSnapshot[] = [];
  for (const [pairKey, { snapshot, eventKey }] of fileSnapshots) {
    const sepIndex = pairKey.indexOf("\u0000");
    const messageKey = pairKey.slice(0, sepIndex);
    const requestId = pairKey.slice(sepIndex + 1);
    const msgTiming = messageTimings.get(pairKey);
    let durationMs: number | undefined;
    let ttftMs: number | undefined;
    let timingEstimated: boolean | undefined;
    if (msgTiming?.startsAtFirstBlock) {
      const startMs = resolveClaudeStartMs(chainNodes, apiRequests, msgTiming);
      if (startMs !== null) {
        const computed = normalizeTiming(
          msgTiming.endMs - startMs,
          msgTiming.firstOutputMs !== null
            ? msgTiming.firstOutputMs - startMs
            : undefined,
          true,
        );
        durationMs = computed.durationMs;
        ttftMs = computed.ttftMs;
        timingEstimated = computed.timingEstimated;
      }
    }
    snapshots.push({
      messageKey,
      requestId,
      eventKey,
      completed: snapshot.completed,
      sessionId: snapshot.entry.sessionId ?? sessionId,
      model: snapshot.entry.model,
      project: snapshot.entry.project,
      timestampMs: snapshot.entry.timestamp.getTime(),
      inputTokens: snapshot.entry.inputTokens,
      outputTokens: snapshot.entry.outputTokens,
      cachedTokens: snapshot.entry.cachedTokens,
      cacheCreationTokens: snapshot.entry.cacheCreationTokens ?? 0,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(ttftMs !== undefined ? { ttftMs } : {}),
      ...(timingEstimated ? { timingEstimated: true } : {}),
    });
  }

  return {
    data: {
      hasMatchingProjectRecord,
      events: Array.from(fileEvents.values()),
      snapshots,
    },
    partial,
  };
}

/** Shared Claude JSONL parser; wrappers choose roots and row ownership. */
export class ClaudeSessionParser implements IParser {
  constructor(
    readonly tool: ToolDefinition,
    private readonly options: ClaudeSessionParserOptions,
  ) {}

  listSourceFiles(): string[] {
    return discoverSourceFiles(this.options).map((file) => file.filePath);
  }

  async parse(): Promise<ParseResult> {
    return this.runParse();
  }

  async parseWithFileCache(fileCache: FileParseCache): Promise<ParseResult> {
    return this.runParse(fileCache);
  }

  private async runParse(fileCache?: FileParseCache): Promise<ParseResult> {
    const files = discoverSourceFiles(this.options);
    const snapshots = new Map<string, Map<string, UsageSnapshot>>();
    const sessionEvents = new Map<string, SessionEvent>();
    const projectSessionIds = new Set<string>();
    const activeCacheKeys = fileCache ? new Set<string>() : null;
    let snapshotOrder = 0;
    let partial = false;

    const loadFileData = (file: SourceFile): CachedClaudeFileData | null => {
      if (!fileCache) {
        const scanned = scanClaudeFile(file, this.tool.id);
        if (scanned.partial) partial = true;
        return scanned.data;
      }
      const cacheKey = `${file.filePath}\u0000${file.entrypointMode}\u0000${file.projectSessionPolicy}\u0000${file.includeUsage ? "1" : "0"}\u0000${file.sessionId}\u0000${file.fileIdentity}`;
      activeCacheKeys?.add(cacheKey);
      const fingerprint = computeFileFingerprint(file.filePath);
      const cached = fileCache.get<CachedClaudeFileData>(cacheKey, fingerprint);
      if (cached) {
        return cached;
      }
      const scanned = scanClaudeFile(file, this.tool.id);
      if (scanned.partial) {
        partial = true;
      } else if (scanned.data) {
        fileCache.set(cacheKey, fingerprint, scanned.data);
      }
      return scanned.data;
    };

    const mergeFile = (file: SourceFile) => {
      const data = loadFileData(file);
      if (!data) return;

      if (
        file.includeUsage &&
        !file.isSubagent &&
        (file.projectSessionPolicy === "file" || data.hasMatchingProjectRecord)
      ) {
        projectSessionIds.add(file.sessionId);
      }

      for (const event of data.events) {
        if (!sessionEvents.has(event.eventKey)) {
          sessionEvents.set(event.eventKey, {
            sessionId: event.sessionId,
            source: this.tool.id,
            project: event.project,
            timestamp: new Date(event.timestampMs),
            role: event.role,
          });
        }
      }

      for (const item of data.snapshots) {
        const event = sessionEvents.get(item.eventKey);
        const entry: TokenUsageEntry = {
          sessionId: event?.sessionId ?? item.sessionId,
          source: this.tool.id,
          model: item.model,
          project: event?.project ?? item.project,
          timestamp: new Date(item.timestampMs),
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
          reasoningTokens: 0,
          cachedTokens: item.cachedTokens,
          cacheCreationTokens: item.cacheCreationTokens,
          ...(item.durationMs !== undefined
            ? { durationMs: item.durationMs }
            : {}),
          ...(item.ttftMs !== undefined ? { ttftMs: item.ttftMs } : {}),
          ...(item.timingEstimated ? { timingEstimated: true } : {}),
        };
        let requests = snapshots.get(item.messageKey);
        if (!requests) {
          requests = new Map();
          snapshots.set(item.messageKey, requests);
        }
        requests.set(
          item.requestId,
          selectSnapshot(requests.get(item.requestId), {
            entry,
            completed: item.completed,
            order: snapshotOrder++,
          }),
        );
      }
    };

    for (const file of files) {
      if (file.includeUsage) mergeFile(file);
    }
    for (const file of files) {
      if (!file.includeUsage && !projectSessionIds.has(file.sessionId)) {
        mergeFile(file);
      }
    }

    if (fileCache && activeCacheKeys) {
      fileCache.prune(activeCacheKeys);
    }

    const entries: TokenUsageEntry[] = [];
    for (const requests of snapshots.values()) {
      const unidentified = requests.get("");
      // 早期流式记录可能没有 requestId；只有一个明确请求时才允许归并。
      if (unidentified && requests.size === 2) {
        const identified = Array.from(requests.entries()).find(([id]) => id);
        if (identified) {
          entries.push(selectSnapshot(unidentified, identified[1]).entry);
          continue;
        }
      }
      entries.push(
        ...Array.from(requests.values(), (snapshot) => snapshot.entry),
      );
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(Array.from(sessionEvents.values()), entries),
      ...(partial ? { partial: true } : {}),
    };
  }
}
