import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  parseOptionalTokenCount,
  safeTimestamp,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const ROOT_DIR = join(homedir(), ".copilot");

const TOOL: ToolDefinition = {
  id: "copilot-cli",
  name: "GitHub Copilot CLI",
  dataDir: ROOT_DIR,
};

interface CopilotEvent {
  type: string;
  timestamp?: unknown;
  data?: {
    context?: {
      gitRoot?: string;
      cwd?: string;
    };
    modelMetrics?: Record<
      string,
      {
        usage?: {
          inputTokens?: unknown;
          outputTokens?: unknown;
          cacheReadTokens?: unknown;
          cacheWriteTokens?: unknown;
        };
      }
    >;
  };
}

type CopilotUsageCounts = {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
};

function collectEventFiles(
  dir: string,
  results: { filePath: string; sessionId: string }[],
  visited: Set<string>,
): void {
  if (!existsSync(dir) || visited.has(dir)) {
    return;
  }

  visited.add(dir);

  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        collectEventFiles(fullPath, results, visited);
        continue;
      }

      if (entry.isFile() && entry.name === "events.jsonl") {
        results.push({
          filePath: fullPath,
          sessionId: basename(dirname(fullPath)),
        });
      }
    }
  } catch {
    // Ignore unreadable directories and keep scanning.
  }
}

function findEventFiles(
  baseDir: string,
): { filePath: string; sessionId: string }[] {
  const results: { filePath: string; sessionId: string }[] = [];
  collectEventFiles(baseDir, results, new Set<string>());
  return results;
}

function getProjectFromContext(
  context: { gitRoot?: string; cwd?: string } | undefined,
): string {
  const gitProject = extractProjectLeaf(context?.gitRoot);
  if (gitProject !== "unknown") return gitProject;
  return extractProjectLeaf(context?.cwd);
}

class CopilotCliParser implements IParser {
  readonly tool = TOOL;

  listSourceFiles(): string[] {
    return findEventFiles(ROOT_DIR).map((file) => file.filePath);
  }

  async parse(): Promise<ParseResult> {
    const eventFiles = findEventFiles(ROOT_DIR);
    if (eventFiles.length === 0) {
      return { buckets: [], sessions: [] };
    }

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const cumulativeUsage = new Map<string, CopilotUsageCounts>();

    for (const { filePath, sessionId } of eventFiles) {
      let content: string;
      try {
        content = readFileSync(filePath, "utf-8");
      } catch {
        continue;
      }

      let currentProject = "unknown";

      for (const line of stripUtf8Bom(content).split("\n")) {
        if (!line.trim()) continue;

        try {
          const obj = JSON.parse(line) as CopilotEvent;
          const timestamp = safeTimestamp(obj.timestamp);

          if (obj.type === "session.start") {
            currentProject = getProjectFromContext(obj.data?.context);
          } else if (obj.type === "session.resume") {
            const resumedProject = getProjectFromContext(obj.data?.context);
            if (resumedProject !== "unknown") {
              currentProject = resumedProject;
            }
          }

          if (timestamp && obj.type === "user.message") {
            sessionEvents.push({
              sessionId,
              source: "copilot-cli",
              project: currentProject,
              timestamp,
              role: "user",
            });
          }

          if (timestamp && obj.type === "assistant.message") {
            sessionEvents.push({
              sessionId,
              source: "copilot-cli",
              project: currentProject,
              timestamp,
              role: "assistant",
            });
          }

          if (obj.type !== "session.shutdown" || !timestamp) {
            continue;
          }

          const modelMetrics = obj.data?.modelMetrics || {};
          for (const [model, metrics] of Object.entries(modelMetrics)) {
            const usage = metrics?.usage;
            if (!usage) continue;

            const totalInput =
              usage.inputTokens === undefined
                ? 0
                : parseOptionalTokenCount(usage.inputTokens);
            const cachedRead =
              usage.cacheReadTokens === undefined
                ? 0
                : parseOptionalTokenCount(usage.cacheReadTokens);
            const cachedWrite =
              usage.cacheWriteTokens === undefined
                ? 0
                : parseOptionalTokenCount(usage.cacheWriteTokens);
            const output =
              usage.outputTokens === undefined
                ? 0
                : parseOptionalTokenCount(usage.outputTokens);
            if (
              totalInput === null ||
              cachedRead === null ||
              cachedWrite === null ||
              output === null
            ) {
              continue;
            }

            // shutdown 是会话/模型累计快照，inputTokens 已包含缓存读写。
            // https://ccusage.com/guide/copilot/
            const key = JSON.stringify([sessionId, model]);
            const previous = cumulativeUsage.get(key) ?? {
              inputTokens: 0,
              outputTokens: 0,
              cachedTokens: 0,
              cacheCreationTokens: 0,
            };
            const inputTokens = Math.max(
              0,
              totalInput - cachedRead - cachedWrite - previous.inputTokens,
            );
            const outputTokens = Math.max(0, output - previous.outputTokens);
            const cachedTokens = Math.max(
              0,
              cachedRead - previous.cachedTokens,
            );
            const cacheCreationTokens = Math.max(
              0,
              cachedWrite - previous.cacheCreationTokens,
            );
            // 保留高水位，重复或晚到的旧快照不能使下次恢复时再次累计旧用量。
            cumulativeUsage.set(key, {
              inputTokens: previous.inputTokens + inputTokens,
              outputTokens: previous.outputTokens + outputTokens,
              cachedTokens: previous.cachedTokens + cachedTokens,
              cacheCreationTokens:
                previous.cacheCreationTokens + cacheCreationTokens,
            });
            if (
              inputTokens +
                outputTokens +
                cachedTokens +
                cacheCreationTokens ===
              0
            ) {
              continue;
            }

            entries.push({
              sessionId,
              source: "copilot-cli",
              model,
              project: currentProject,
              timestamp,
              inputTokens,
              outputTokens,
              reasoningTokens: 0,
              cachedTokens,
              cacheCreationTokens,
            });
          }
        } catch {
          // Ignore malformed lines and continue scanning the event log.
        }
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }

  isInstalled(): boolean {
    return existsSync(ROOT_DIR);
  }
}

registerParser(new CopilotCliParser());
