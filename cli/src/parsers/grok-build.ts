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
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "grok-build";
const TOOL_NAME = "Grok Build";
const DEFAULT_DATA_DIR = join(homedir(), ".grok", "sessions");
const DEFAULT_ARCHIVE_DIR = join(homedir(), ".grok", "archived_sessions");

/**
 * Grok Build (grok TUI) session storage:
 *   ~/.grok/sessions/<url-encoded-cwd>/<sessionId>/updates.jsonl
 *   ~/.grok/sessions/<url-encoded-cwd>/<sessionId>/summary.json
 *   ~/.grok/sessions/<url-encoded-cwd>/<sessionId>/events.jsonl
 *
 * Token usage lives on `sessionUpdate: "turn_completed"` records inside
 * updates.jsonl (methods: `session/update` or `_x.ai/session/update`):
 *   usage.inputTokens / outputTokens / cachedReadTokens / reasoningTokens
 *   usage.modelUsage[modelId] — per-model breakdown when present
 *
 * Note: `inputTokens` already includes cache reads; `outputTokens` already
 * includes reasoning — we subtract to match TokenArena's non-overlapping
 * token categories.
 */

function createToolDefinition(dataDir: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir,
  };
}

export function projectFromEncodedCwd(encoded: string): string {
  try {
    return extractProjectLeaf(decodeURIComponent(encoded));
  } catch {
    return extractProjectLeaf(encoded);
  }
}

function resolveTimestamp(obj: {
  timestamp?: unknown;
  params?: { update?: { _meta?: { agentTimestampMs?: unknown } } };
  _meta?: { agentTimestampMs?: unknown };
}): Date | null {
  const ms =
    obj._meta?.agentTimestampMs ?? obj.params?.update?._meta?.agentTimestampMs;
  const agentTs = safeTimestamp(ms);
  if (agentTs) return agentTs;

  return safeTimestamp(obj.timestamp);
}

interface GrokModelUsage {
  inputTokens?: unknown;
  outputTokens?: unknown;
  totalTokens?: unknown;
  cachedReadTokens?: unknown;
  reasoningTokens?: unknown;
  modelCalls?: unknown;
  apiDurationMs?: unknown;
}

interface GrokTurnUsage extends GrokModelUsage {
  modelUsage?: Record<string, GrokModelUsage>;
  numTurns?: unknown;
}

function pushUsageEntries(
  entries: Map<string, TokenUsageEntry[]>,
  args: {
    eventKey: string;
    sessionId: string;
    project: string;
    timestamp: Date;
    usage: GrokTurnUsage;
    fallbackModel: string;
  },
): void {
  const { eventKey, sessionId, project, timestamp, usage, fallbackModel } =
    args;
  const modelUsage = usage.modelUsage;

  const models =
    modelUsage && Object.keys(modelUsage).length > 0
      ? Object.entries(modelUsage)
      : ([[fallbackModel, usage]] as Array<[string, GrokModelUsage]>);

  const modelEntries: TokenUsageEntry[] = [];
  for (const [model, mu] of models) {
    if (!mu || typeof mu !== "object") continue;
    const cached = safeTokenCount(mu.cachedReadTokens);
    const rawInput = safeTokenCount(mu.inputTokens);
    const rawOutput = safeTokenCount(mu.outputTokens);
    const reasoning = Math.min(rawOutput, safeTokenCount(mu.reasoningTokens));
    const inputTokens = Math.max(0, rawInput - cached);
    const outputTokens = Math.max(0, rawOutput - reasoning);

    if (
      inputTokens === 0 &&
      outputTokens === 0 &&
      cached === 0 &&
      reasoning === 0
    ) {
      continue;
    }

    modelEntries.push({
      sessionId,
      source: TOOL_ID,
      model: model || fallbackModel || "unknown",
      project,
      timestamp,
      inputTokens,
      outputTokens,
      reasoningTokens: reasoning,
      cachedTokens: cached,
    });
  }
  // Empty replay snapshots must not wipe out previously recorded usage.
  if (modelEntries.length === 0 && (entries.get(eventKey)?.length ?? 0) > 0) {
    return;
  }
  // 重放完整快照时整体替换，不能留下旧快照中已消失的模型条目。
  entries.set(eventKey, modelEntries);
}

interface DiscoveredGrokSession {
  sessionDir: string;
  project: string;
  sessionId: string;
}

function findSessionDirs(dataDir: string): DiscoveredGrokSession[] {
  const results: DiscoveredGrokSession[] = [];
  if (!existsSync(dataDir)) return results;

  let projectDirs: import("node:fs").Dirent[];
  try {
    projectDirs = readdirSync(dataDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const projectEntry of projectDirs) {
    if (!projectEntry.isDirectory()) continue;
    // Skip sqlite / non-session artifacts at the sessions root
    if (projectEntry.name.endsWith(".sqlite")) continue;

    const projectDir = join(dataDir, projectEntry.name);
    const project = projectFromEncodedCwd(projectEntry.name);

    let sessionEntries: import("node:fs").Dirent[];
    try {
      sessionEntries = readdirSync(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory()) continue;
      const sessionDir = join(projectDir, sessionEntry.name);
      if (!existsSync(join(sessionDir, "updates.jsonl"))) continue;
      results.push({
        sessionDir,
        project,
        sessionId: sessionEntry.name,
      });
    }
  }

  return results;
}

function readFallbackModel(sessionDir: string): string {
  const summaryPath = join(sessionDir, "summary.json");
  const content = readFileSafe(summaryPath);
  if (!content) return "unknown";
  try {
    const summary = JSON.parse(stripUtf8Bom(content)) as {
      current_model_id?: string;
    };
    return summary.current_model_id || "unknown";
  } catch {
    return "unknown";
  }
}

export class GrokBuildParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly useDefaultInstallProbe: boolean;
  private readonly dataDir: string;
  private readonly archiveDir?: string;

  constructor(dataDir?: string, archiveDir?: string) {
    this.useDefaultInstallProbe = dataDir === undefined;
    this.dataDir = dataDir ?? DEFAULT_DATA_DIR;
    this.archiveDir =
      archiveDir ?? (dataDir === undefined ? DEFAULT_ARCHIVE_DIR : undefined);
    this.tool = createToolDefinition(this.dataDir);
  }

  private discoverSessions(): DiscoveredGrokSession[] {
    const bySessionId = new Map<string, DiscoveredGrokSession>();
    // Active sessions take precedence over archived copies with the same sessionId.
    for (const session of findSessionDirs(this.dataDir)) {
      if (!bySessionId.has(session.sessionId)) {
        bySessionId.set(session.sessionId, session);
      }
    }
    if (this.archiveDir) {
      for (const session of findSessionDirs(this.archiveDir)) {
        if (!bySessionId.has(session.sessionId)) {
          bySessionId.set(session.sessionId, session);
        }
      }
    }
    return Array.from(bySessionId.values()).sort((a, b) =>
      a.sessionDir.localeCompare(b.sessionDir),
    );
  }

  async parse(): Promise<ParseResult> {
    const entries = new Map<string, TokenUsageEntry[]>();
    const sessionEvents = new Map<string, SessionEvent>();
    const sessions = this.discoverSessions();

    for (const { sessionDir, project, sessionId } of sessions) {
      const updatesPath = join(sessionDir, "updates.jsonl");
      const content = readFileSafe(updatesPath);
      if (!content) continue;

      const fallbackModel = readFallbackModel(sessionDir);
      // Streaming user chunks share a promptId — count once per prompt.
      const seenUserPrompts = new Set<string>();
      const ANON_USER_OPEN = "__anon_user_open";

      for (const [lineNumber, line] of stripUtf8Bom(content)
        .split("\n")
        .entries()) {
        if (!line.trim()) continue;
        let obj: {
          method?: string;
          timestamp?: unknown;
          params?: {
            sessionId?: string;
            update?: {
              sessionUpdate?: string;
              prompt_id?: string;
              stop_reason?: string;
              usage?: GrokTurnUsage;
              model_id?: string;
              content?: unknown;
              _meta?: {
                agentTimestampMs?: unknown;
                promptId?: string;
                updateType?: string;
              };
            };
          };
          _meta?: { agentTimestampMs?: unknown };
        };
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== "object") continue;

        if (
          obj.method !== "session/update" &&
          obj.method !== "_x.ai/session/update"
        )
          continue;
        const update = obj.params?.update;
        if (!update) continue;

        const ts = resolveTimestamp(obj);
        if (!ts) continue;

        const sid = obj.params?.sessionId || sessionId;
        const updateType = update.sessionUpdate;
        const promptId = update.prompt_id || update._meta?.promptId || null;

        if (updateType === "user_message_chunk") {
          const key = promptId ?? ANON_USER_OPEN;
          if (seenUserPrompts.has(key)) continue;
          seenUserPrompts.add(key);

          sessionEvents.set(
            JSON.stringify([
              sid,
              "user",
              key,
              promptId ? null : ts.toISOString(),
            ]),
            {
              sessionId: sid,
              source: TOOL_ID,
              project,
              timestamp: ts,
              role: "user",
            },
          );
          continue;
        }

        // turn_completed is the authoritative assistant boundary + usage source.
        // Skip agent_message_chunk to avoid double-counting streaming deltas.
        if (updateType && updateType !== "turn_completed") continue;
        if (!updateType && !update.usage) continue;

        seenUserPrompts.delete(ANON_USER_OPEN);

        // prompt_id 标识一次独立调用；归档副本和重放快照只保留一份最新用量。
        // 无稳定 prompt ID 时，时间戳不足以区分同秒多轮；保守保留独立事件。
        const eventKey = promptId
          ? JSON.stringify([sid, promptId])
          : JSON.stringify([sid, "anonymous", updatesPath, lineNumber]);
        if (
          (sessionEvents.get(eventKey)?.timestamp.getTime() ?? -Infinity) >
          ts.getTime()
        )
          continue;
        sessionEvents.set(eventKey, {
          sessionId: sid,
          source: TOOL_ID,
          project,
          timestamp: ts,
          role: "assistant",
        });

        const usage = update.usage;
        if (!usage) continue;

        pushUsageEntries(entries, {
          eventKey,
          sessionId: sid,
          project,
          timestamp: ts,
          usage,
          fallbackModel: update.model_id || fallbackModel,
        });
      }
    }

    const usageEntries = [...entries.values()].flat();
    return {
      buckets: aggregateToBuckets(usageEntries),
      sessions: extractSessions([...sessionEvents.values()], usageEntries),
    };
  }

  listSourceFiles(): string[] {
    const files: string[] = [];
    for (const { sessionDir } of this.discoverSessions()) {
      files.push(join(sessionDir, "updates.jsonl"));
      const summaryPath = join(sessionDir, "summary.json");
      if (existsSync(summaryPath)) {
        files.push(summaryPath);
      }
    }
    return files;
  }

  isInstalled(): boolean {
    if (
      existsSync(this.dataDir) ||
      (this.archiveDir && existsSync(this.archiveDir))
    ) {
      return true;
    }
    if (!this.useDefaultInstallProbe) {
      return false;
    }
    return (
      existsSync(join(homedir(), ".grok")) ||
      existsSync(join(homedir(), ".local", "bin", "grok"))
    );
  }
}

registerParser(new GrokBuildParser());
