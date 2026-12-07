import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { readFileSafe } from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "droid";
const TOOL_NAME = "Droid";
const DEFAULT_DATA_DIR = join(homedir(), ".factory", "sessions");

interface DroidMessageEvent {
  type?: unknown;
  timestamp?: unknown;
  message?: {
    role?: unknown;
  };
}

interface DroidSettings {
  model?: unknown;
  tokenUsage?: {
    inputTokens?: unknown;
    outputTokens?: unknown;
    cacheReadTokens?: unknown;
    thinkingTokens?: unknown;
  };
}

function createToolDefinition(dataDir: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir,
  };
}

function findSessionFiles(dir: string): string[] {
  const results: string[] = [];
  if (!existsSync(dir)) return results;

  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...findSessionFiles(fullPath));
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        results.push(fullPath);
      }
    }
  } catch {
    // Ignore unreadable directories and keep scanning.
  }

  return results;
}

export function extractDroidProject(slug: string): string {
  const parts = slug.split("-").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "unknown";
}

export class DroidParser implements IParser {
  readonly tool: ToolDefinition;

  constructor(private readonly dataDir = DEFAULT_DATA_DIR) {
    this.tool = createToolDefinition(dataDir);
  }

  async parse(): Promise<ParseResult> {
    const sessionFiles = findSessionFiles(this.dataDir);
    if (sessionFiles.length === 0) {
      return { buckets: [], sessions: [] };
    }

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    let partial = false;

    for (const filePath of sessionFiles) {
      const sessionId = filePath;
      const project = extractDroidProject(basename(dirname(filePath)));
      let lastMessageTimestamp: Date | null = null;

      const content = readFileSafe(filePath);
      if (content === null) {
        if (existsSync(filePath)) partial = true;
        continue;
      }
      if (!content) continue;

      for (const line of stripUtf8Bom(content).split("\n")) {
        if (!line.trim()) continue;

        let obj: DroidMessageEvent;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            partial = true;
            continue;
          }
          obj = parsed as DroidMessageEvent;
        } catch {
          partial = true;
          continue;
        }

        if (obj.type !== "message" || obj.timestamp == null) continue;

        const timestamp = safeTimestamp(obj.timestamp);
        if (!timestamp) continue;

        const role = obj.message?.role;
        if (role !== "user" && role !== "assistant") continue;

        if (
          lastMessageTimestamp === null ||
          timestamp.getTime() >= lastMessageTimestamp.getTime()
        ) {
          lastMessageTimestamp = timestamp;
        }

        sessionEvents.push({
          sessionId,
          source: TOOL_ID,
          project,
          timestamp,
          role,
        });
      }

      const settingsPath = join(
        dirname(filePath),
        `${basename(filePath, ".jsonl")}.settings.json`,
      );
      const settingsContent = readFileSafe(settingsPath);
      if (settingsContent === null) {
        if (existsSync(settingsPath)) partial = true;
        continue;
      }
      if (!settingsContent || lastMessageTimestamp === null) continue;

      let settings: DroidSettings;
      try {
        const parsed: unknown = JSON.parse(stripUtf8Bom(settingsContent));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          partial = true;
          continue;
        }
        settings = parsed as DroidSettings;
      } catch {
        partial = true;
        continue;
      }

      const tokenUsage = settings.tokenUsage;
      if (!tokenUsage || typeof tokenUsage !== "object") continue;

      const rawInput = safeTokenCount(tokenUsage.inputTokens);
      const rawOutput = safeTokenCount(tokenUsage.outputTokens);
      const cachedTokens = safeTokenCount(tokenUsage.cacheReadTokens);
      const reasoningTokens = Math.min(
        rawOutput,
        safeTokenCount(tokenUsage.thinkingTokens),
      );
      const inputTokens = Math.max(0, rawInput - cachedTokens);
      const outputTokens = rawOutput - reasoningTokens;

      if (
        inputTokens === 0 &&
        outputTokens === 0 &&
        cachedTokens === 0 &&
        reasoningTokens === 0
      ) {
        continue;
      }

      entries.push({
        sessionId,
        source: TOOL_ID,
        model:
          typeof settings.model === "string" && settings.model.trim()
            ? settings.model.trim()
            : "unknown",
        project,
        timestamp: lastMessageTimestamp,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cachedTokens,
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
      ...(partial ? { partial: true } : {}),
    };
  }

  listSourceFiles(): string[] {
    const files: string[] = [];
    for (const filePath of findSessionFiles(this.dataDir)) {
      files.push(filePath);
      const settingsPath = join(
        dirname(filePath),
        `${basename(filePath, ".jsonl")}.settings.json`,
      );
      if (existsSync(settingsPath)) {
        files.push(settingsPath);
      }
    }
    return files;
  }

  isInstalled(): boolean {
    return existsSync(this.dataDir);
  }
}

registerParser(new DroidParser());
