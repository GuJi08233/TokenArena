import { existsSync, readdirSync, realpathSync } from "node:fs";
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
  readFileSafe,
  trimTrailingSeparators,
} from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  parseOptionalTokenCount,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "qwen-code";
const TOOL_NAME = "Qwen Code";
const DEFAULT_DATA_DIR = join(homedir(), ".qwen", "tmp");

interface QwenUsage {
  promptTokenCount?: unknown;
  candidatesTokenCount?: unknown;
  cachedContentTokenCount?: unknown;
  thoughtsTokenCount?: unknown;
  cacheCreationTokenCount?: unknown;
  cacheCreationInputTokens?: unknown;
  cache_creation_input_tokens?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
}

interface QwenEvent {
  type?: string;
  timestamp?: unknown;
  cwd?: string;
  uuid?: string;
  model?: string;
  usageMetadata?: QwenUsage;
  usage?: QwenUsage;
}

export interface QwenCodeParserOptions {
  dataDir?: string;
}

function createToolDefinition(dataDir: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir,
  };
}

function normalizeForPrefix(value: string): string {
  return trimTrailingSeparators(value.replace(/\\/g, "/"));
}

function findSessionFilesWithStatus(baseDir: string): {
  files: string[];
  partial: boolean;
} {
  const results: string[] = [];
  let partial = false;
  if (!existsSync(baseDir)) return { files: results, partial };

  try {
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;

      const chatsDir = join(baseDir, entry.name, "chats");
      if (!existsSync(chatsDir)) continue;

      try {
        for (const file of readdirSync(chatsDir)) {
          if (file.endsWith(".jsonl")) {
            results.push(join(chatsDir, file));
          }
        }
      } catch {
        partial = true;
      }
    }
  } catch {
    partial = true;
  }

  return { files: results, partial };
}

function findSessionFiles(baseDir: string): string[] {
  return findSessionFilesWithStatus(baseDir).files;
}

export function resolveQwenProject(
  cwd: string | undefined,
  filePath: string,
  dataDir = DEFAULT_DATA_DIR,
): string {
  if (cwd) {
    return extractProjectLeaf(cwd);
  }

  const normalizedFilePath = normalizeForPrefix(filePath);
  const normalizedDataDir = normalizeForPrefix(dataDir);
  const prefix = `${normalizedDataDir}/`;

  if (!normalizedFilePath.startsWith(prefix)) {
    return "unknown";
  }

  const relativePath = normalizedFilePath.slice(prefix.length);
  const projectId = relativePath.split("/")[0];
  return projectId || "unknown";
}

export class QwenCodeParser implements IParser {
  readonly tool: ToolDefinition;
  /**
   * Where current releases keep chats: `<qwen home>/projects/<cwd>/chats`,
   * beside the `tmp` directory older ones used (0.25.0 writes only here).
   * Reading `tmp` alone found nothing while `isInstalled()` stayed true,
   * which made the whole source a silent zero, as ffbd1ad found for dsh.
   */
  private readonly projectsDir: string;

  constructor(private readonly dataDir = DEFAULT_DATA_DIR) {
    this.tool = createToolDefinition(dataDir);
    this.projectsDir = join(dirname(dataDir), "projects");
  }

  async parse(): Promise<ParseResult> {
    const tmpScan = findSessionFilesWithStatus(this.dataDir);
    const projectsScan = findSessionFilesWithStatus(this.projectsDir);
    let partial = tmpScan.partial || projectsScan.partial;

    const sessionFiles = [
      ...tmpScan.files.map((filePath) => ({
        filePath,
        root: this.dataDir,
      })),
      ...projectsScan.files.map((filePath) => ({
        filePath,
        root: this.projectsDir,
      })),
    ];
    if (sessionFiles.length === 0) {
      return partial
        ? { buckets: [], sessions: [], partial: true }
        : { buckets: [], sessions: [] };
    }

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    // A record seen once is skipped everywhere: a chat present in both
    // layouts, as after a migration, must count once, tokens and session.
    const seenUuids = new Set<string>();
    const seenCanonicalPaths = new Set<string>();

    for (const { filePath, root } of sessionFiles) {
      let canonicalPath = filePath;
      try {
        canonicalPath = realpathSync(filePath);
      } catch {
        // Keep original path; readFileSafe below flags unreadable files.
      }
      if (seenCanonicalPaths.has(canonicalPath)) continue;
      seenCanonicalPaths.add(canonicalPath);

      const rawContent = readFileSafe(filePath);
      if (rawContent === null) {
        partial = true;
        continue;
      }

      const content = stripUtf8Bom(rawContent);
      if (!content) continue;

      const sessionId = canonicalPath;

      for (const line of content.split("\n")) {
        if (!line.trim()) continue;

        try {
          const obj = JSON.parse(line) as QwenEvent;
          if (!obj || typeof obj !== "object") {
            partial = true;
            continue;
          }

          const timestamp = safeTimestamp(obj.timestamp);
          if (!timestamp) continue;

          const project = resolveQwenProject(obj.cwd, filePath, root);

          if (typeof obj.uuid === "string" && obj.uuid.length > 0) {
            if (seenUuids.has(obj.uuid)) continue;
            seenUuids.add(obj.uuid);
          }

          if (obj.type === "user" || obj.type === "assistant") {
            sessionEvents.push({
              sessionId,
              source: TOOL_ID,
              project,
              timestamp,
              role: obj.type,
            });
          }

          if (obj.type !== "assistant") continue;

          const usage = obj.usageMetadata || obj.usage;
          if (!usage || typeof usage !== "object") continue;

          const totalInput =
            parseOptionalTokenCount(usage.promptTokenCount) ??
            parseOptionalTokenCount(usage.input_tokens) ??
            0;
          const candidatesTokens = parseOptionalTokenCount(
            usage.candidatesTokenCount,
          );
          const totalOutput =
            candidatesTokens ??
            parseOptionalTokenCount(usage.output_tokens) ??
            0;
          const cachedTokens = safeTokenCount(usage.cachedContentTokenCount);
          const reasoningTokens = safeTokenCount(usage.thoughtsTokenCount);
          const cacheCreationTokens =
            parseOptionalTokenCount(usage.cacheCreationInputTokens) ??
            parseOptionalTokenCount(usage.cache_creation_input_tokens) ??
            parseOptionalTokenCount(usage.cacheCreationTokenCount) ??
            0;

          if (
            totalInput === 0 &&
            totalOutput === 0 &&
            cachedTokens === 0 &&
            cacheCreationTokens === 0 &&
            reasoningTokens === 0
          ) {
            continue;
          }

          // Gemini-style candidatesTokenCount is disjoint from thoughtsTokenCount.
          const outputTokens =
            candidatesTokens !== null
              ? totalOutput
              : Math.max(0, totalOutput - reasoningTokens);

          entries.push({
            sessionId,
            source: TOOL_ID,
            model: obj.model || "unknown",
            project,
            timestamp,
            inputTokens: Math.max(0, totalInput - cachedTokens),
            outputTokens,
            reasoningTokens,
            cachedTokens,
            ...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
          });
        } catch {
          partial = true;
        }
      }
    }

    const result: ParseResult = {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
    if (partial) {
      result.partial = true;
    }
    return result;
  }

  listSourceFiles(): string[] {
    return [
      ...findSessionFiles(this.dataDir),
      ...findSessionFiles(this.projectsDir),
    ];
  }

  isInstalled(): boolean {
    return existsSync(this.dataDir) || existsSync(this.projectsDir);
  }
}

registerParser(new QwenCodeParser());
