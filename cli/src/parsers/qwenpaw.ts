import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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

const TOOL_ID = "qwenpaw";
const TOOL_NAME = "QwenPaw";
const DEFAULT_USAGE_PATH = join(homedir(), ".qwenpaw", "token_usage.json");
const DEFAULT_WORKSPACE_PATH = join(homedir(), ".qwenpaw", "workspace");

interface QwenPawUsageRecord {
  provider_id?: unknown;
  model_name?: unknown;
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  call_count?: unknown;
}

type QwenPawUsageFile = Record<string, unknown>;

interface QwenPawChatRecord {
  channel?: unknown;
  created_at?: string;
  id?: string;
  name?: string;
  session_id?: unknown;
  user_id?: unknown;
  status?: string;
  updated_at?: string;
}

interface QwenPawChatsFile {
  chats: QwenPawChatRecord[];
  version: number;
}

interface QwenPawSessionContent {
  type: string;
  text?: string;
  thinking?: string;
  input?: unknown;
  output?: unknown;
}

interface QwenPawMessage {
  id: string;
  name: string;
  role: "user" | "assistant" | "system";
  content: QwenPawSessionContent[];
  timestamp: unknown;
  metadata?: Record<string, unknown>;
}

interface QwenPawAgentData {
  memory?: {
    content: unknown;
  };
}

interface QwenPawSessionFile {
  agent?: QwenPawAgentData;
}

interface IndexedSessionFile {
  fileName: string;
  prefix: string;
  sessionId: string;
  content: string;
}

interface SessionFileIndex {
  byPrefixAndSession: Map<string, IndexedSessionFile>;
  bySessionId: Map<string, IndexedSessionFile[]>;
  partial: boolean;
}

export interface QwenPawParserOptions {
  usagePath?: string;
  workspacePath?: string;
}

function createToolDefinition(usagePath: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir: usagePath,
  };
}

function parseUsageDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timestamp = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(timestamp.getTime()) ||
    timestamp.getUTCFullYear() !== year ||
    timestamp.getUTCMonth() !== month - 1 ||
    timestamp.getUTCDate() !== day
  ) {
    return null;
  }

  return safeTimestamp(timestamp);
}

function getString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveModel(recordKey: string, record: QwenPawUsageRecord): string {
  const providerId = getString(record.provider_id);
  const modelName = getString(record.model_name);

  if (providerId && modelName) {
    return `${providerId}:${modelName}`;
  }

  return modelName || recordKey || "unknown";
}

export class QwenPawParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly usagePath: string;
  private readonly workspacePath: string;

  constructor(options: QwenPawParserOptions = {}) {
    this.usagePath = options.usagePath || DEFAULT_USAGE_PATH;
    this.workspacePath = options.workspacePath || DEFAULT_WORKSPACE_PATH;
    this.tool = createToolDefinition(this.usagePath);
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    let partial = false;

    if (existsSync(this.usagePath)) {
      const rawContent = readFileSafe(this.usagePath);
      if (rawContent === null) {
        partial = true;
      } else if (rawContent.trim().length > 0) {
        try {
          const parsed = JSON.parse(stripUtf8Bom(rawContent)) as unknown;
          if (!isPlainObject(parsed)) {
            partial = true;
          } else {
            const usageFile = parsed as QwenPawUsageFile;
            for (const [dateKey, recordsByModel] of Object.entries(usageFile)) {
              const timestamp = parseUsageDate(dateKey);
              if (!timestamp || !isPlainObject(recordsByModel)) {
                continue;
              }

              for (const [recordKey, record] of Object.entries(
                recordsByModel,
              )) {
                if (!isPlainObject(record)) {
                  continue;
                }

                const usageRecord = record as QwenPawUsageRecord;
                const inputTokens = safeTokenCount(usageRecord.prompt_tokens);
                const outputTokens = safeTokenCount(
                  usageRecord.completion_tokens,
                );
                if (inputTokens === 0 && outputTokens === 0) {
                  continue;
                }

                entries.push({
                  source: TOOL_ID,
                  model: resolveModel(recordKey, usageRecord),
                  project: "unknown",
                  timestamp,
                  inputTokens,
                  outputTokens,
                  reasoningTokens: 0,
                  cachedTokens: 0,
                });
              }
            }
          }
        } catch {
          partial = true;
        }
      }
    }

    const workspaceResult = await this.parseWorkspaceSessions();
    sessionEvents.push(...workspaceResult.events);
    if (workspaceResult.partial) {
      partial = true;
    }

    const result: ParseResult = {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, []),
    };
    if (partial) {
      result.partial = true;
    }
    return result;
  }

  private async parseWorkspaceSessions(): Promise<{
    events: SessionEvent[];
    partial: boolean;
  }> {
    const events: SessionEvent[] = [];
    let partial = false;

    if (!existsSync(this.workspacePath)) {
      return { events, partial };
    }

    let workspaceDirs: string[];
    try {
      workspaceDirs = readdirSync(this.workspacePath);
    } catch {
      return { events, partial: true };
    }

    for (const workspaceDir of workspaceDirs) {
      const workspacePath = join(this.workspacePath, workspaceDir);
      const chatsPath = join(workspacePath, "chats.json");
      const sessionsPath = join(workspacePath, "sessions");

      if (!existsSync(chatsPath)) {
        continue;
      }

      // Parse chats.json to get session metadata
      const chatsContent = readFileSafe(chatsPath);
      if (chatsContent === null) {
        partial = true;
        continue;
      }

      let chatsFile: QwenPawChatsFile;
      try {
        chatsFile = JSON.parse(stripUtf8Bom(chatsContent)) as QwenPawChatsFile;
      } catch {
        partial = true;
        continue;
      }

      if (!chatsFile || !Array.isArray(chatsFile.chats)) {
        continue;
      }

      // Parse individual session files
      const sessionIndex = this.getSessionFiles(sessionsPath);
      if (sessionIndex.partial) {
        partial = true;
      }

      const processedSessionKeys = new Set<string>();

      for (const chat of chatsFile.chats) {
        if (!isPlainObject(chat)) {
          continue;
        }
        const sessionId =
          typeof chat.session_id === "string" ? chat.session_id.trim() : "";
        if (!sessionId) {
          continue;
        }

        const channel =
          typeof chat.channel === "string" ? chat.channel.trim() : "";
        const userId =
          typeof chat.user_id === "string" ? chat.user_id.trim() : "";

        const matchedFile = this.resolveSessionFile(
          sessionIndex,
          sessionId,
          channel,
          userId,
        );
        if (!matchedFile) {
          continue;
        }

        const dedupeKey = `${workspaceDir}\0${matchedFile.fileName}`;
        if (processedSessionKeys.has(dedupeKey)) {
          continue;
        }
        processedSessionKeys.add(dedupeKey);

        // Scope by workspace (and channel when multiple files share a sessionId)
        // so extractSessions hashes each distinct session cleanly to 16 hex chars.
        const hasCollision =
          (sessionIndex.bySessionId.get(sessionId)?.length ?? 0) > 1;
        const scopedSessionId =
          hasCollision && channel
            ? `${workspaceDir}:${channel}:${sessionId}`
            : hasCollision
              ? `${workspaceDir}:${matchedFile.prefix}:${sessionId}`
              : `${workspaceDir}:${sessionId}`;

        try {
          const sessionData = JSON.parse(
            stripUtf8Bom(matchedFile.content),
          ) as QwenPawSessionFile;
          const sessionMessages = this.extractMessages(sessionData);

          for (const msg of sessionMessages) {
            const timestamp = safeTimestamp(msg.timestamp);
            if (!timestamp) {
              continue;
            }
            events.push({
              sessionId: scopedSessionId,
              source: TOOL_ID,
              project: workspaceDir,
              timestamp,
              role: msg.role as "user" | "assistant",
            });
          }
        } catch {
          partial = true;
        }
      }
    }

    return { events, partial };
  }

  private resolveSessionFile(
    index: SessionFileIndex,
    sessionId: string,
    channel: string,
    userId: string,
  ): IndexedSessionFile | undefined {
    if (channel) {
      const byChannel = index.byPrefixAndSession.get(
        `${channel}\0${sessionId}`,
      );
      if (byChannel) {
        return byChannel;
      }
    }

    if (userId) {
      const byUser = index.byPrefixAndSession.get(`${userId}\0${sessionId}`);
      if (byUser) {
        return byUser;
      }
    }

    const candidates = index.bySessionId.get(sessionId);
    if (candidates && candidates.length === 1) {
      return candidates[0];
    }

    return undefined;
  }

  private getSessionFiles(sessionsPath: string): SessionFileIndex {
    const byPrefixAndSession = new Map<string, IndexedSessionFile>();
    const bySessionId = new Map<string, IndexedSessionFile[]>();
    let partial = false;

    if (!existsSync(sessionsPath)) {
      return { byPrefixAndSession, bySessionId, partial };
    }

    let sessionFileNames: string[];
    try {
      sessionFileNames = readdirSync(sessionsPath);
    } catch {
      return { byPrefixAndSession, bySessionId, partial: true };
    }

    for (const fileName of sessionFileNames) {
      if (!fileName.endsWith(".json")) {
        continue;
      }

      const filePath = join(sessionsPath, fileName);
      const content = readFileSafe(filePath);
      if (content === null) {
        partial = true;
        continue;
      }

      // Extract prefix and session_id from filename: "{channel_or_user}_{session_id}.json"
      const stem = fileName.slice(0, -".json".length);
      const sepIndex = stem.indexOf("_");
      const prefix = sepIndex > 0 ? stem.slice(0, sepIndex) : "";
      const sessionId = (
        sepIndex >= 0 ? stem.slice(sepIndex + 1) : stem
      ).trim();

      if (!sessionId) {
        continue;
      }

      const entry: IndexedSessionFile = {
        fileName,
        prefix,
        sessionId,
        content,
      };
      if (prefix) {
        byPrefixAndSession.set(`${prefix}\0${sessionId}`, entry);
      }
      const list = bySessionId.get(sessionId);
      if (list) {
        list.push(entry);
      } else {
        bySessionId.set(sessionId, [entry]);
      }
    }

    return { byPrefixAndSession, bySessionId, partial };
  }

  private extractMessages(sessionData: QwenPawSessionFile): QwenPawMessage[] {
    const messages: QwenPawMessage[] = [];
    const content = sessionData?.agent?.memory?.content;

    if (!Array.isArray(content)) {
      return messages;
    }

    for (const tuple of content) {
      if (!Array.isArray(tuple)) {
        continue;
      }

      const [messageData] = tuple;
      if (!messageData || typeof messageData !== "object") {
        continue;
      }

      const msg = messageData as unknown as QwenPawMessage;

      // Only include user and assistant messages (skip system messages)
      if ((msg.role === "user" || msg.role === "assistant") && msg.timestamp) {
        messages.push(msg);
      }
    }

    return messages;
  }

  listSourceFiles(): string[] {
    const files: string[] = [];
    if (existsSync(this.usagePath)) {
      files.push(this.usagePath);
    }
    if (existsSync(this.workspacePath)) {
      try {
        for (const workspaceDir of readdirSync(this.workspacePath)) {
          const wsPath = join(this.workspacePath, workspaceDir);
          const chatsPath = join(wsPath, "chats.json");
          if (!existsSync(chatsPath)) continue;
          files.push(chatsPath);
          const sessionsPath = join(wsPath, "sessions");
          if (!existsSync(sessionsPath)) continue;
          try {
            for (const fileName of readdirSync(sessionsPath)) {
              if (fileName.endsWith(".json")) {
                files.push(join(sessionsPath, fileName));
              }
            }
          } catch {
            // Ignore unreadable session directories.
          }
        }
      } catch {
        // Ignore unreadable workspace directory.
      }
    }
    return files;
  }

  isInstalled(): boolean {
    return existsSync(this.usagePath) || existsSync(this.workspacePath);
  }
}

registerParser(new QwenPawParser());
