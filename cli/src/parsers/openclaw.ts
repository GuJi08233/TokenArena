import { createHash } from "node:crypto";
import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { registerParser } from "./registry";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "openclaw";
const TOOL_NAME = "OpenClaw";
const DEFAULT_DATA_DIR = join(homedir(), ".openclaw");
const LEGACY_ROOT_NAMES = [".clawdbot", ".moltbot", ".moldbot"];

const TOOL: ToolDefinition = {
  id: TOOL_ID,
  name: TOOL_NAME,
  dataDir: DEFAULT_DATA_DIR,
};

interface OpenClawUsage {
  input?: number;
  inputTokens?: number;
  input_tokens?: number;
  promptTokens?: number;
  prompt_tokens?: number;
  output?: number;
  outputTokens?: number;
  output_tokens?: number;
  completionTokens?: number;
  completion_tokens?: number;
  cacheRead?: number;
  cacheReadTokens?: number;
  cache_read?: number;
  cache_read_input_tokens?: number;
  cachedTokens?: number;
  cached_tokens?: number;
  prompt_cache_hit_tokens?: number;
  cacheWrite?: number;
  cacheWriteTokens?: number;
  cache_write?: number;
  cache_creation_input_tokens?: number;
  cacheCreationTokens?: number;
  cache_creation_tokens?: number;
  prompt_cache_write_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  reasoningOutputTokens?: number;
  reasoningTokens?: number;
  reasoning_tokens?: number;
  thinkingTokens?: number;
  thinking_tokens?: number;
  thoughts?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  promptTokensDetails?: { cachedTokens?: number; cached_tokens?: number };
  input_tokens_details?: { cached_tokens?: number };
  inputTokensDetails?: { cachedTokens?: number; cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
  completionTokensDetails?: {
    reasoningTokens?: number;
    reasoning_tokens?: number;
  };
  output_tokens_details?: { reasoning_tokens?: number };
  outputTokensDetails?: {
    reasoningTokens?: number;
    reasoning_tokens?: number;
  };
}

interface OpenClawMessage {
  id?: string;
  type?: string;
  timestamp?: string | number;
  message?: {
    id?: string;
    responseId?: string;
    requestId?: string;
    role?: string;
    timestamp?: string | number;
    model?: string;
    responseModel?: string;
    provider?: string;
    stopReason?: string;
    content?: unknown;
    usage?: OpenClawUsage;
  };
  model?: string;
}

function toSafeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : 0;
}

function getPositiveToken(
  usage: OpenClawUsage,
  ...keys: Array<keyof OpenClawUsage>
): number {
  for (const key of keys) {
    const count = toSafeTokenCount(usage[key]);
    if (count > 0) return count;
  }
  return 0;
}

function firstPositiveNumber(...values: unknown[]): number {
  for (const value of values) {
    const count = toSafeTokenCount(value);
    if (count > 0) return count;
  }
  return 0;
}

function getNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

function parseTimestamp(value: string | number | undefined): Date | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ts = new Date(value <= 100_000_000_000 ? value * 1000 : value);
    return Number.isNaN(ts.getTime()) ? null : ts;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ts = new Date(trimmed);
    return Number.isNaN(ts.getTime()) ? null : ts;
  }
  return null;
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

/**
 * Normalize OpenClaw usage across Pi, Anthropic, and OpenAI formats into
 * mutually disjoint TokenArena categories.
 *
 * - Pi (`input`, `cacheRead`, `cacheWrite`) and Anthropic (`input_tokens`,
 *   `cache_read_input_tokens`, `cache_creation_input_tokens`) report uncached
 *   input disjoint from cache counts.
 * - OpenAI Chat (`prompt_tokens`/`promptTokens`) and OpenAI detail fields
 *   (`*_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`) include
 *   cached tokens inside input, so cached tokens are subtracted to avoid
 *   double-counting.
 * - Reasoning tokens reported alongside output/completion are split out from
 *   `outputTokens`.
 */
export function extractOpenClawUsage(usage: OpenClawUsage): {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
} {
  const rawOutput = getPositiveToken(
    usage,
    "output",
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
  );
  const reasoningTokens = firstPositiveNumber(
    usage.reasoningOutputTokens,
    usage.reasoningTokens,
    usage.reasoning_tokens,
    usage.thinkingTokens,
    usage.thinking_tokens,
    usage.thoughts,
    usage.completion_tokens_details?.reasoning_tokens,
    usage.completionTokensDetails?.reasoningTokens,
    usage.completionTokensDetails?.reasoning_tokens,
    usage.output_tokens_details?.reasoning_tokens,
    usage.outputTokensDetails?.reasoningTokens,
    usage.outputTokensDetails?.reasoning_tokens,
  );
  const outputTokens = Math.max(0, rawOutput - reasoningTokens);

  const explicitCacheWrite = getPositiveToken(
    usage,
    "cacheWrite",
    "cacheWriteTokens",
    "cache_write",
    "cache_creation_input_tokens",
    "cacheCreationTokens",
    "cache_creation_tokens",
  );
  const promptCacheWrite = toSafeTokenCount(usage.prompt_cache_write_tokens);
  const ttlCacheWrite =
    toSafeTokenCount(usage.cache_creation?.ephemeral_5m_input_tokens) +
    toSafeTokenCount(usage.cache_creation?.ephemeral_1h_input_tokens);

  let cacheCreationTokens = 0;
  let cacheWriteIncludedInInput = false;
  if (explicitCacheWrite > 0) {
    cacheCreationTokens = explicitCacheWrite;
  } else if (promptCacheWrite > 0) {
    cacheCreationTokens = promptCacheWrite;
    cacheWriteIncludedInInput = true;
  } else {
    cacheCreationTokens = ttlCacheWrite;
  }

  const explicitCacheRead = getPositiveToken(
    usage,
    "cacheRead",
    "cacheReadTokens",
    "cache_read",
    "cache_read_input_tokens",
  );
  const detailedCacheRead = firstPositiveNumber(
    usage.prompt_cache_hit_tokens,
    usage.cachedTokens,
    usage.cached_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.promptTokensDetails?.cachedTokens,
    usage.promptTokensDetails?.cached_tokens,
    usage.input_tokens_details?.cached_tokens,
    usage.inputTokensDetails?.cachedTokens,
    usage.inputTokensDetails?.cached_tokens,
  );

  let cachedTokens = 0;
  let cacheReadFromOpenAiDetail = false;
  if (explicitCacheRead > 0) {
    cachedTokens = explicitCacheRead;
  } else if (detailedCacheRead > 0) {
    cachedTokens = detailedCacheRead;
    cacheReadFromOpenAiDetail = true;
  }

  const disjointStyleInput = getPositiveToken(
    usage,
    "input",
    "inputTokens",
    "input_tokens",
  );
  const promptStyleInput = getPositiveToken(
    usage,
    "promptTokens",
    "prompt_tokens",
  );

  let rawInput = 0;
  let inputFromPromptKey = false;
  if (disjointStyleInput > 0) {
    rawInput = disjointStyleInput;
  } else if (promptStyleInput > 0) {
    rawInput = promptStyleInput;
    inputFromPromptKey = true;
  }

  let inputTokens = rawInput;
  if (inputFromPromptKey || cacheReadFromOpenAiDetail) {
    const cacheSubset =
      cachedTokens + (cacheWriteIncludedInInput ? cacheCreationTokens : 0);
    if (
      rawInput >= cacheSubset &&
      (cacheCreationTokens === 0 ||
        cacheWriteIncludedInInput ||
        cacheReadFromOpenAiDetail)
    ) {
      inputTokens = rawInput - cacheSubset;
    }
  }

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
  };
}

function usageIdentity(
  obj: OpenClawMessage,
  tsIso: string,
  model: string,
  usage: OpenClawUsage,
) {
  const msg = obj.message;
  const recordId =
    getNonEmptyString(obj.id) ??
    getNonEmptyString(msg?.id) ??
    getNonEmptyString(msg?.responseId) ??
    getNonEmptyString(msg?.requestId);
  const semantic = createHash("sha256")
    .update(
      canonicalJson({
        timestamp: tsIso,
        model,
        provider: msg?.provider,
        stopReason: msg?.stopReason,
        content: msg?.content,
        usage,
      }),
    )
    .digest("hex");

  return {
    semantic,
    request: recordId ? JSON.stringify([recordId, tsIso]) : semantic,
    hasId: Boolean(recordId),
  };
}

export function getOpenClawRoots(homeDir = homedir()): string[] {
  const roots = [join(homeDir, ".openclaw")];

  try {
    const profileRoots = readdirSync(homeDir, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && /^\.openclaw-.+/.test(entry.name),
      )
      .map((entry) => join(homeDir, entry.name))
      .sort((left, right) => left.localeCompare(right));

    roots.push(...profileRoots);
  } catch {
    // Ignore unreadable home directories and fall back to well-known roots.
  }

  roots.push(...LEGACY_ROOT_NAMES.map((name) => join(homeDir, name)));

  return Array.from(new Set(roots));
}

export class OpenClawParser implements IParser {
  readonly tool = TOOL;

  constructor(
    private readonly resolveRoots: () => string[] = getOpenClawRoots,
  ) {}

  private discoverSessionFiles(): Array<{ filePath: string; project: string }> {
    const discovered: Array<{ filePath: string; project: string }> = [];
    const seenRealPaths = new Set<string>();

    for (const root of this.resolveRoots()) {
      const agentsDir = join(root, "agents");
      if (!existsSync(agentsDir)) continue;

      let agentDirs: Dirent[];
      try {
        agentDirs = readdirSync(agentsDir, { withFileTypes: true }).filter(
          (d) => d.isDirectory(),
        );
      } catch {
        continue;
      }

      for (const agentDir of agentDirs) {
        const project = agentDir.name;
        const sessionsDir = join(agentsDir, agentDir.name, "sessions");
        if (!existsSync(sessionsDir)) continue;

        let files: string[];
        try {
          files = readdirSync(sessionsDir)
            .filter((f) => f.endsWith(".jsonl"))
            .sort((left, right) => left.localeCompare(right));
        } catch {
          continue;
        }

        for (const file of files) {
          const filePath = join(sessionsDir, file);
          let realPath = filePath;
          try {
            realPath = realpathSync(filePath);
          } catch {
            // Fall back to discovered path if realpath cannot be resolved.
          }
          if (seenRealPaths.has(realPath)) continue;
          seenRealPaths.add(realPath);
          discovered.push({ filePath, project });
        }
      }
    }

    return discovered;
  }

  listSourceFiles(): string[] {
    return this.discoverSessionFiles().map((file) => file.filePath);
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const seenRequests = new Set<string>();
    const seenSemantics = new Set<string>();
    const legacySemantics = new Set<string>();

    for (const { filePath, project } of this.discoverSessionFiles()) {
      let content: string;
      try {
        content = readFileSync(filePath, "utf-8");
      } catch {
        continue;
      }

      const seenFileUserEvents = new Set<string>();

      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line) as OpenClawMessage;

          if (obj.type !== "message") continue;
          const msg = obj.message;
          if (!msg) continue;

          const ts =
            parseTimestamp(obj.timestamp) ?? parseTimestamp(msg.timestamp);
          if (!ts) continue;
          if (msg.role !== "user" && msg.role !== "assistant") continue;

          if (msg.role === "user") {
            const userId =
              getNonEmptyString(obj.id) ?? getNonEmptyString(msg.id);
            if (userId) {
              const userKey = JSON.stringify([userId, ts.toISOString()]);
              if (seenFileUserEvents.has(userKey)) continue;
              seenFileUserEvents.add(userKey);
            }
            sessionEvents.push({
              sessionId: filePath,
              source: TOOL_ID,
              project,
              timestamp: ts,
              role: "user",
            });
            continue;
          }

          const usage = msg.usage;
          if (!usage) {
            sessionEvents.push({
              sessionId: filePath,
              source: TOOL_ID,
              project,
              timestamp: ts,
              role: "assistant",
            });
            continue;
          }

          const counts = extractOpenClawUsage(usage);
          if (
            counts.inputTokens +
              counts.outputTokens +
              counts.reasoningTokens +
              counts.cachedTokens +
              counts.cacheCreationTokens ===
            0
          ) {
            sessionEvents.push({
              sessionId: filePath,
              source: TOOL_ID,
              project,
              timestamp: ts,
              role: "assistant",
            });
            continue;
          }

          const model =
            getNonEmptyString(msg.responseModel) ??
            getNonEmptyString(msg.model) ??
            getNonEmptyString(obj.model) ??
            "unknown";
          const identity = usageIdentity(obj, ts.toISOString(), model, usage);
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
            sessionId: filePath,
            source: TOOL_ID,
            project,
            timestamp: ts,
            role: "assistant",
          });

          entries.push({
            sessionId: filePath,
            source: TOOL_ID,
            model,
            project,
            timestamp: ts,
            inputTokens: counts.inputTokens,
            outputTokens: counts.outputTokens,
            reasoningTokens: counts.reasoningTokens,
            cachedTokens: counts.cachedTokens,
            cacheCreationTokens: counts.cacheCreationTokens,
          });
        } catch {}
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }

  isInstalled(): boolean {
    return this.resolveRoots().some((root) => existsSync(join(root, "agents")));
  }
}

registerParser(new OpenClawParser());
