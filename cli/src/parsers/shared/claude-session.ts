import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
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
import type { IParser, ToolDefinition } from "../types";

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
    if (custom.startsWith("~")) custom = join(home, custom.slice(1));
    custom = trimTrailingSeparators(custom, "/\\") || custom;
    roots.push(custom);
  }

  const seen = new Set<string>();
  const unique: string[] = [];
  for (const root of roots) {
    let key = root;
    try {
      key = realpathSync(root);
    } catch {
      // dir may not exist yet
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
    const files = discoverSourceFiles(this.options);
    const snapshots = new Map<string, Map<string, UsageSnapshot>>();
    const sessionEvents = new Map<string, SessionEvent>();
    const projectSessionIds = new Set<string>();
    let snapshotOrder = 0;

    const scanFile = (file: SourceFile) => {
      const content = readFileSafe(file.filePath);
      if (!content) return;
      const sessionId = file.sessionId;
      if (
        file.includeUsage &&
        !file.isSubagent &&
        file.projectSessionPolicy === "file"
      ) {
        projectSessionIds.add(sessionId);
      }

      for (const [lineIndex, line] of content.split("\n").entries()) {
        if (!line.trim()) continue;
        try {
          const record = asRecord(JSON.parse(line));
          if (!record || !acceptsRecord(record, file.entrypointMode)) {
            continue;
          }
          if (
            file.includeUsage &&
            !file.isSubagent &&
            file.projectSessionPolicy === "matching-record"
          ) {
            projectSessionIds.add(sessionId);
          }
          if (
            typeof record.timestamp !== "string" &&
            typeof record.timestamp !== "number"
          ) {
            continue;
          }
          const timestamp = new Date(record.timestamp);
          if (Number.isNaN(timestamp.getTime())) continue;

          const message = asRecord(record.message);
          const messageId = getIdentifier(message?.id);
          const requestId =
            getIdentifier(record.requestId) ??
            getIdentifier(record.request_id) ??
            "";
          const uuid = getIdentifier(record.uuid);
          // 无 ID 的旧记录用文件相对位置和内容识别副本，保留同文件内独立的相同行。
          const anonymousId =
            uuid || messageId
              ? ""
              : createHash("sha256")
                  .update(JSON.stringify([file.fileIdentity, lineIndex, line]))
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
            !sessionEvents.has(eventKey) &&
            (record.type === "user" ||
              record.type === "assistant" ||
              record.type === "tool_use" ||
              record.type === "tool_result")
          ) {
            sessionEvents.set(eventKey, {
              sessionId,
              source: this.tool.id,
              project: file.project,
              timestamp,
              role: isHumanPromptRecord(record) ? "user" : "assistant",
            });
          }

          if (!file.includeUsage || record.type !== "assistant" || !message)
            continue;
          const usage = asRecord(message.usage);
          if (!usage) continue;
          const cacheCreation = asRecord(usage.cache_creation);
          // TTL 明细是合计的拆分，仅在缺失合计时回退，不能重复相加。
          const cacheCreationTokens = tokenCount(
            usage.cache_creation_input_tokens ??
              tokenCount(cacheCreation?.ephemeral_5m_input_tokens) +
                tokenCount(cacheCreation?.ephemeral_1h_input_tokens),
          );
          const event = sessionEvents.get(eventKey);
          const entry: TokenUsageEntry = {
            sessionId: event?.sessionId ?? sessionId,
            source: this.tool.id,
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
          let requests = snapshots.get(messageKey);
          if (!requests) {
            requests = new Map();
            snapshots.set(messageKey, requests);
          }
          requests.set(
            requestId,
            selectSnapshot(requests.get(requestId), {
              entry,
              completed: getIdentifier(message.stop_reason) !== null,
              order: snapshotOrder++,
            }),
          );
        } catch {
          // 单行损坏不阻断其余会话记录。
        }
      }
    };

    for (const file of files) {
      if (file.includeUsage) scanFile(file);
    }
    for (const file of files) {
      if (!file.includeUsage && !projectSessionIds.has(file.sessionId)) {
        scanFile(file);
      }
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
    };
  }
}
