import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import {
  extractSessionId,
  findJsonlFiles,
  readFileSafe,
} from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  normalizeTiming,
  projectFromWorkspaceUri,
} from "./shared/antigravity-meta";
import {
  parseOptionalTokenCount,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "letcode";
const TOOL_NAME = "LetCode";

const DEFAULT_CONFIG_DIR = join(homedir(), ".config", "letcode");
const DEFAULT_SESSIONS_DIR = join(DEFAULT_CONFIG_DIR, "sessions");

interface LetcodeEvent {
  kind?: string;
  phase?: string;
  usage_completeness?: string;
  session_id?: string;
  logical_request_id?: string;
  attempt?: number | string;
  root?: string;
  model?: string;
  timestamp_ms?: number | string;
  provider_input_tokens?: number | string;
  provider_output_tokens?: number | string;
  provider_cached_tokens?: number | string;
  provider_reasoning_tokens?: number | string;
  provider_total_tokens?: number | string;
}

function getLetcodeSessionsDirs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const dirs = [
    env.TOKEN_ARENA_LETCODE_DIR,
    env.XDG_CONFIG_HOME
      ? join(env.XDG_CONFIG_HOME, "letcode", "sessions")
      : undefined,
    DEFAULT_SESSIONS_DIR,
  ].filter((value): value is string => Boolean(value));

  return Array.from(new Set(dirs));
}

/**
 * Split one request's provider counts into the non-overlapping fields the
 * upload sums.
 *
 * LetCode reports OpenAI-style counts: `provider_input_tokens` includes the
 * cached prompt and `provider_output_tokens` the reasoning, as
 * `provider_total_tokens` = input + output shows. Adding cached and reasoning
 * on top counted them twice, the bug 221c670 fixed for ZCode. The reported
 * total decides which subsets are included; without one, a subset no larger
 * than its parent is taken to be inside it.
 */
function splitProviderUsage(row: LetcodeEvent) {
  const input = safeTokenCount(row.provider_input_tokens);
  const output = safeTokenCount(row.provider_output_tokens);
  const cached = safeTokenCount(row.provider_cached_tokens);
  const reasoning = safeTokenCount(row.provider_reasoning_tokens);

  let cachedInInput = cached <= input;
  let reasoningInOutput = reasoning <= output;

  const total = parseOptionalTokenCount(row.provider_total_tokens);
  if (total !== null) {
    if (total === input + output) {
      cachedInInput = true;
      reasoningInOutput = true;
    } else if (total === input + output + reasoning) {
      cachedInInput = true;
      reasoningInOutput = false;
    } else if (total === input + output + cached) {
      cachedInInput = false;
      reasoningInOutput = true;
    } else if (total === input + output + cached + reasoning) {
      cachedInInput = false;
      reasoningInOutput = false;
    }
  }

  return {
    inputTokens: cachedInInput ? Math.max(0, input - cached) : input,
    outputTokens: reasoningInOutput ? Math.max(0, output - reasoning) : output,
    cachedTokens: cached,
    reasoningTokens: reasoning,
  };
}

function parseTimestamp(value: unknown): Date | null {
  return safeTimestamp(value);
}

function shouldCountTelemetry(event: LetcodeEvent): boolean {
  if (event.kind !== "llm_request_telemetry") {
    return false;
  }

  if (event.phase !== "completed") {
    return false;
  }

  // Prefer provider-reported usage. Skip pre-request / missing usage rows.
  if (event.usage_completeness === "usage_missing") {
    return false;
  }

  return true;
}

function toSessionRole(kind: string | undefined): "user" | "assistant" | null {
  if (kind === "user_message") {
    return "user";
  }

  if (kind === "assistant_message") {
    return "assistant";
  }

  return null;
}

export class LetcodeParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly sessionsDirs: string[];

  constructor(sessionsDir?: string | string[]) {
    this.sessionsDirs = sessionsDir
      ? Array.isArray(sessionsDir)
        ? sessionsDir
        : [sessionsDir]
      : getLetcodeSessionsDirs();
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: this.sessionsDirs[0] ?? DEFAULT_SESSIONS_DIR,
    };
  }

  private discoverCanonicalFiles(): string[] {
    const files: string[] = [];
    const seenRealPaths = new Set<string>();

    for (const sessionsDir of this.sessionsDirs) {
      for (const filePath of findJsonlFiles(sessionsDir)) {
        let canonicalPath = filePath;
        try {
          canonicalPath = realpathSync(filePath);
        } catch {
          // Keep original path; readFileSafe below flags unreadable files.
        }
        if (seenRealPaths.has(canonicalPath)) continue;
        seenRealPaths.add(canonicalPath);
        files.push(filePath);
      }
    }

    return files;
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const seenEntryKeys = new Set<string>();
    let partial = false;

    for (const filePath of this.discoverCanonicalFiles()) {
      const rawContent = readFileSafe(filePath);
      if (rawContent === null) {
        partial = true;
        continue;
      }

      const content = stripUtf8Bom(rawContent);
      if (!content.trim()) continue;

      const rows: LetcodeEvent[] = [];
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            rows.push(parsed as LetcodeEvent);
          } else {
            partial = true;
          }
        } catch {
          partial = true;
        }
      }
      if (rows.length === 0) continue;

      const fallbackSessionId =
        extractSessionId(filePath) || basename(filePath);
      let project = "unknown";
      for (const row of rows) {
        if (row.kind === "session_workspace" && typeof row.root === "string") {
          const resolved = projectFromWorkspaceUri(row.root);
          if (resolved) {
            project = resolved;
            break;
          }
        }
      }
      const requestStartMs = new Map<string, number>();

      for (const row of rows) {
        const sessionId =
          typeof row.session_id === "string" && row.session_id
            ? row.session_id
            : fallbackSessionId;
        const timestamp = parseTimestamp(row.timestamp_ms);
        if (!timestamp) continue;

        if (
          row.kind === "llm_request_telemetry" &&
          row.phase === "started" &&
          row.logical_request_id
        ) {
          const reqKey = `${sessionId}|${row.logical_request_id}|${row.attempt ?? 1}`;
          requestStartMs.set(reqKey, timestamp.getTime());
        }

        const role = toSessionRole(row.kind);
        if (role) {
          sessionEvents.push({
            sessionId,
            source: TOOL_ID,
            project,
            timestamp,
            role,
          });
        }

        if (!shouldCountTelemetry(row)) {
          continue;
        }

        const { inputTokens, outputTokens, cachedTokens, reasoningTokens } =
          splitProviderUsage(row);

        if (inputTokens + outputTokens + cachedTokens + reasoningTokens === 0) {
          continue;
        }

        const model =
          typeof row.model === "string" && row.model ? row.model : "unknown";

        // Include logical_request_id + attempt so distinct same-ms requests
        // with identical token counts are never dropped.
        const entryKey = JSON.stringify([
          sessionId,
          row.logical_request_id ?? "",
          row.attempt ?? "",
          timestamp.toISOString(),
          model,
          inputTokens,
          outputTokens,
          cachedTokens,
          reasoningTokens,
        ]);
        if (seenEntryKeys.has(entryKey)) {
          continue;
        }
        seenEntryKeys.add(entryKey);

        let durationMs: number | undefined;
        let timingEstimated: boolean | undefined;
        if (row.logical_request_id) {
          const reqKey = `${sessionId}|${row.logical_request_id}|${row.attempt ?? 1}`;
          const startMs = requestStartMs.get(reqKey);
          if (startMs !== undefined) {
            const timing = normalizeTiming(
              timestamp.getTime() - startMs,
              undefined,
              true,
            );
            durationMs = timing.durationMs;
            timingEstimated = timing.timingEstimated;
          }
        }

        entries.push({
          sessionId,
          source: TOOL_ID,
          model,
          project,
          timestamp,
          inputTokens,
          outputTokens,
          reasoningTokens,
          cachedTokens,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(timingEstimated ? { timingEstimated } : {}),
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
    return this.discoverCanonicalFiles();
  }

  isInstalled(): boolean {
    return this.sessionsDirs.some((dir) => existsSync(dir));
  }
}

registerParser(new LetcodeParser());
