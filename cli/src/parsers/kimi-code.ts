import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { readFileSafe } from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import { normalizeTiming, type RequestTiming } from "./shared/antigravity-meta";
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "kimi-code";
const TOOL_NAME = "Kimi Code";
const DEFAULT_SESSIONS_DIR = join(homedir(), ".kimi-code", "sessions");
const DEFAULT_CONFIG_PATH = join(homedir(), ".kimi-code", "workspaces.json");

const USER_EVENT_TYPES = new Set([
  "UserMessage",
  "user_message",
  "Input",
  "turn.prompt",
]);
const ASSISTANT_EVENT_TYPES = new Set([
  "AssistantMessage",
  "assistant_message",
  "Output",
  "ModelOutput",
  "AssistantOutput",
]);

interface KimiTokenUsage {
  input_other?: unknown;
  output?: unknown;
  input_cache_read?: unknown;
  input_cache_creation?: unknown;
  // New format field names
  inputOther?: unknown;
  inputCacheRead?: unknown;
  inputCacheCreation?: unknown;
}

interface KimiPayload {
  timestamp?: unknown;
  model?: unknown;
  role?: unknown;
  token_usage?: KimiTokenUsage;
  message_id?: unknown;
}

interface KimiEvent {
  type?: unknown;
  timestamp?: unknown;
  time?: unknown; // Unix timestamp in milliseconds for usage.record
  payload?: KimiPayload;
  event?: {
    type?: unknown;
    usage?: KimiTokenUsage;
    llmFirstTokenLatencyMs?: unknown;
    llmStreamDurationMs?: unknown;
  };
  // New format fields for usage.record and llm.request
  model?: unknown;
  modelAlias?: unknown;
  usage?: KimiTokenUsage;
  usageScope?: unknown;
}

export interface KimiCodeParserOptions {
  sessionsDir?: string;
  configPath?: string;
}

function createToolDefinition(dataDir: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir,
  };
}

function isModelPlaceholder(value: unknown): boolean {
  return (
    typeof value !== "string" || !value || /^__[^_]+(?:_[^_]+)*__$/.test(value)
  );
}

function findWireFiles(
  baseDir: string,
): Array<{ filePath: string; workDirHash: string }> {
  const results: Array<{ filePath: string; workDirHash: string }> = [];
  if (!existsSync(baseDir)) return results;

  try {
    for (const workDir of readdirSync(baseDir, { withFileTypes: true })) {
      if (!workDir.isDirectory()) continue;

      const workDirPath = join(baseDir, workDir.name);
      try {
        for (const session of readdirSync(workDirPath, {
          withFileTypes: true,
        })) {
          if (!session.isDirectory()) continue;

          const sessionPath = join(workDirPath, session.name);
          // New structure: agents/<agent>/wire.jsonl (scan all agents, not just main)
          const agentsDir = join(sessionPath, "agents");
          let foundAgentWire = false;
          if (existsSync(agentsDir)) {
            try {
              for (const agent of readdirSync(agentsDir, {
                withFileTypes: true,
              })) {
                if (!agent.isDirectory()) continue;
                const agentWireFile = join(agentsDir, agent.name, "wire.jsonl");
                if (existsSync(agentWireFile)) {
                  results.push({
                    filePath: agentWireFile,
                    workDirHash: workDir.name,
                  });
                  foundAgentWire = true;
                }
              }
            } catch {
              // Ignore unreadable agents directory.
            }
          }
          if (foundAgentWire) continue;

          // Legacy structure: wire.jsonl directly in session dir
          const legacyWireFile = join(sessionPath, "wire.jsonl");
          if (existsSync(legacyWireFile)) {
            results.push({
              filePath: legacyWireFile,
              workDirHash: workDir.name,
            });
          }
        }
      } catch {
        // Ignore unreadable session directories and keep scanning.
      }
    }
  } catch {
    return results;
  }

  return results.sort((a, b) => a.filePath.localeCompare(b.filePath));
}

function classifyKimiRole(
  type: unknown,
  payload: KimiPayload | undefined,
): SessionEvent["role"] | null {
  if (payload?.role === "user" || payload?.role === "assistant") {
    return payload.role;
  }

  if (typeof type !== "string") return null;

  if (USER_EVENT_TYPES.has(type)) {
    return "user";
  }

  if (ASSISTANT_EVENT_TYPES.has(type)) {
    return "assistant";
  }

  if (type.toLowerCase().includes("assistant")) {
    return "assistant";
  }

  return null;
}

function loadProjectMapFromFile(
  configPath: string,
  projectMap: Map<string, string>,
): void {
  const content = readFileSafe(configPath);
  if (!content) return;

  try {
    const parsed: unknown = JSON.parse(stripUtf8Bom(content));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const config = parsed as {
      workspaces?: unknown;
      projects?: unknown;
    };

    // New format: workspaces.json with { root, name }
    const workspaces = config.workspaces ?? config.projects;
    if (
      !workspaces ||
      typeof workspaces !== "object" ||
      Array.isArray(workspaces)
    ) {
      return;
    }

    for (const [hash, info] of Object.entries(
      workspaces as Record<string, unknown>,
    )) {
      if (projectMap.has(hash)) continue;
      if (typeof info === "string") {
        if (!info.trim()) continue;
        projectMap.set(hash, extractProjectLeaf(info));
        continue;
      }
      if (!info || typeof info !== "object" || Array.isArray(info)) {
        continue;
      }

      const record = info as {
        root?: unknown;
        path?: unknown;
        dir?: unknown;
        name?: unknown;
      };
      const pathValue =
        (typeof record.root === "string" && record.root.trim()) ||
        (typeof record.path === "string" && record.path.trim()) ||
        (typeof record.dir === "string" && record.dir.trim()) ||
        undefined;
      const explicitName =
        typeof record.name === "string" && record.name.trim()
          ? record.name.trim()
          : undefined;
      if (!pathValue && !explicitName) continue;

      projectMap.set(hash, explicitName ?? extractProjectLeaf(pathValue));
    }
  } catch {
    // Ignore unreadable config and fall back to work-dir hashes.
  }
}

export class KimiCodeParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly sessionsDir: string;
  private readonly configPath: string;

  constructor(options: KimiCodeParserOptions = {}) {
    this.sessionsDir = options.sessionsDir || DEFAULT_SESSIONS_DIR;
    this.configPath = options.configPath || DEFAULT_CONFIG_PATH;
    this.tool = createToolDefinition(this.sessionsDir);
  }

  private resolveConfigPaths(): string[] {
    const paths: string[] = [];
    if (existsSync(this.configPath)) {
      paths.push(this.configPath);
    }
    const legacyConfigPath = join(dirname(this.configPath), "kimi.json");
    if (legacyConfigPath !== this.configPath && existsSync(legacyConfigPath)) {
      paths.push(legacyConfigPath);
    }
    return paths;
  }

  async parse(): Promise<ParseResult> {
    const wireFiles = findWireFiles(this.sessionsDir);
    if (wireFiles.length === 0) {
      return { buckets: [], sessions: [] };
    }

    const projectMap = new Map<string, string>();
    for (const cfgPath of this.resolveConfigPaths()) {
      loadProjectMapFromFile(cfgPath, projectMap);
    }

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const seenMessageIds = new Set<string>();
    let partial = false;

    for (const { filePath, workDirHash } of wireFiles) {
      const content = readFileSafe(filePath);
      if (content === null) {
        if (existsSync(filePath)) partial = true;
        continue;
      }
      if (!content) continue;

      const sessionId = filePath;
      const project = projectMap.get(workDirHash) || workDirHash;
      let currentModel = "unknown";
      let lastTimestampRaw: unknown;
      const pendingTimingsByUsage = new Map<string, RequestTiming[]>();
      const pendingEntriesByUsage = new Map<string, TokenUsageEntry[]>();

      const makeUsageKey = (u: KimiTokenUsage) =>
        `${safeTokenCount(u.input_other ?? u.inputOther)}|${safeTokenCount(u.output)}|${safeTokenCount(u.input_cache_read ?? u.inputCacheRead)}|${safeTokenCount(u.input_cache_creation ?? u.inputCacheCreation)}`;

      for (const line of stripUtf8Bom(content).split("\n")) {
        if (!line.trim()) continue;

        let obj: KimiEvent;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            partial = true;
            continue;
          }
          obj = parsed as KimiEvent;
        } catch {
          partial = true;
          continue;
        }

        // Capture native step.end timing (`llmFirstTokenLatencyMs` + `llmStreamDurationMs`)
        if (
          obj.type === "context.append_loop_event" &&
          obj.event?.type === "step.end"
        ) {
          const firstRaw = obj.event.llmFirstTokenLatencyMs;
          const streamRaw = obj.event.llmStreamDurationMs;
          const timing =
            typeof firstRaw === "number" &&
            Number.isFinite(firstRaw) &&
            firstRaw >= 0 &&
            typeof streamRaw === "number" &&
            Number.isFinite(streamRaw) &&
            streamRaw >= 0
              ? normalizeTiming(firstRaw + streamRaw, firstRaw, false)
              : {};
          if (timing.durationMs !== undefined && obj.event.usage) {
            const key = makeUsageKey(obj.event.usage);
            const waitingEntries = pendingEntriesByUsage.get(key);
            const target = waitingEntries?.shift();
            if (target) {
              target.durationMs = timing.durationMs;
              if (timing.ttftMs !== undefined) target.ttftMs = timing.ttftMs;
            } else {
              const queue = pendingTimingsByUsage.get(key) ?? [];
              queue.push(timing);
              pendingTimingsByUsage.set(key, queue);
            }
          }
          continue;
        }

        // Handle llm.request / model.bind: track real model name for aliased usage records
        if (obj.type === "llm.request" || obj.type === "model.bind") {
          if (typeof obj.model === "string" && !isModelPlaceholder(obj.model)) {
            currentModel = obj.model;
          }
          continue;
        }

        // Handle new format: usage.record (no payload, uses top-level time)
        if (obj.type === "usage.record") {
          const timestamp = safeTimestamp(obj.time);
          if (!timestamp) continue;

          const usage = obj.usage;
          if (!usage || typeof usage !== "object") continue;

          const inputTokens = safeTokenCount(
            usage.input_other ?? usage.inputOther,
          );
          const outputTokens = safeTokenCount(usage.output);
          const cachedTokens = safeTokenCount(
            usage.input_cache_read ?? usage.inputCacheRead,
          );
          const cacheCreationTokens = safeTokenCount(
            usage.input_cache_creation ?? usage.inputCacheCreation,
          );

          if (
            inputTokens === 0 &&
            outputTokens === 0 &&
            cachedTokens === 0 &&
            cacheCreationTokens === 0
          ) {
            continue;
          }

          sessionEvents.push({
            sessionId,
            source: TOOL_ID,
            project,
            timestamp,
            role: "assistant",
          });

          const model =
            typeof obj.model === "string" && !isModelPlaceholder(obj.model)
              ? obj.model
              : currentModel;

          const key = makeUsageKey(usage);
          const matchedTiming = pendingTimingsByUsage.get(key)?.shift();
          const entry: TokenUsageEntry = {
            sessionId,
            source: TOOL_ID,
            model,
            project,
            timestamp,
            inputTokens,
            outputTokens,
            reasoningTokens: 0,
            cachedTokens,
            cacheCreationTokens,
            ...(matchedTiming?.durationMs !== undefined
              ? { durationMs: matchedTiming.durationMs }
              : {}),
            ...(matchedTiming?.ttftMs !== undefined
              ? { ttftMs: matchedTiming.ttftMs }
              : {}),
          };
          entries.push(entry);
          if (!matchedTiming) {
            const waiting = pendingEntriesByUsage.get(key) ?? [];
            waiting.push(entry);
            pendingEntriesByUsage.set(key, waiting);
          }
          continue;
        }

        // Handle legacy format with payload
        const payload = obj.payload;
        if (!payload || typeof payload !== "object") continue;

        if (
          typeof payload.model === "string" &&
          !isModelPlaceholder(payload.model)
        ) {
          currentModel = payload.model;
        }

        const timestampValue =
          payload.timestamp ?? obj.timestamp ?? lastTimestampRaw;
        const timestamp = safeTimestamp(timestampValue);
        if (payload.timestamp != null) {
          lastTimestampRaw = payload.timestamp;
        } else if (obj.timestamp != null) {
          lastTimestampRaw = obj.timestamp;
        }

        const role = classifyKimiRole(obj.type, payload);
        if (role && timestamp) {
          sessionEvents.push({
            sessionId,
            source: TOOL_ID,
            project,
            timestamp,
            role,
          });
        }

        // Handle legacy format: StatusUpdate
        if (obj.type !== "StatusUpdate") continue;

        const tokenUsage = payload.token_usage;
        if (!tokenUsage || typeof tokenUsage !== "object" || !timestamp) {
          continue;
        }

        const inputTokens = safeTokenCount(tokenUsage.input_other);
        const outputTokens = safeTokenCount(tokenUsage.output);
        const cachedTokens = safeTokenCount(tokenUsage.input_cache_read);
        const cacheCreationTokens = safeTokenCount(
          tokenUsage.input_cache_creation,
        );

        if (
          inputTokens === 0 &&
          outputTokens === 0 &&
          cachedTokens === 0 &&
          cacheCreationTokens === 0
        ) {
          continue;
        }

        if (typeof payload.message_id === "string" && payload.message_id) {
          if (seenMessageIds.has(payload.message_id)) continue;
          seenMessageIds.add(payload.message_id);
        }

        if (!role) {
          sessionEvents.push({
            sessionId,
            source: TOOL_ID,
            project,
            timestamp,
            role: "assistant",
          });
        }

        entries.push({
          sessionId,
          source: TOOL_ID,
          model: currentModel,
          project,
          timestamp,
          inputTokens,
          outputTokens,
          reasoningTokens: 0,
          cachedTokens,
          cacheCreationTokens,
        });
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
      ...(partial ? { partial: true } : {}),
    };
  }

  listSourceFiles(): string[] {
    const files = findWireFiles(this.sessionsDir).map((file) => file.filePath);
    files.push(...this.resolveConfigPaths());
    return files;
  }

  isInstalled(): boolean {
    return existsSync(this.sessionsDir);
  }
}

registerParser(new KimiCodeParser());
