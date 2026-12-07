import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, win32 } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import { hasInvalidTokenCounts } from "../domain/token-usage";
import { isHumanPromptRecord } from "../domain/transcript-roles";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import {
  extractProjectFromPath,
  findJsonlFiles,
  readFileSafe,
} from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import { safeTimestamp, stripUtf8Bom } from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "qoder-cn";
const TOOL_NAME = "Qoder CN CLI";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function getString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}

export function getQoderCnConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  const configured = env.QODERCN_CONFIG_DIR?.trim();
  if (configured) {
    const expanded = expandHome(configured, home);
    if (isAbsolute(expanded) || win32.isAbsolute(expanded)) return expanded;
  }
  return join(home, ".qoder-cn");
}

function parseTimestamp(value: unknown): Date | null {
  return safeTimestamp(value);
}

function tokenCount(value: unknown): number {
  if (value == null) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Number.NaN;
}

function cacheCreationCount(usage: JsonRecord): number {
  const total = tokenCount(usage.cache_creation_input_tokens);
  if (Number.isNaN(total)) return total;
  if (usage.cache_creation_input_tokens != null) return total;

  const creation = asRecord(usage.cache_creation);
  if (!creation) return 0;
  return (
    tokenCount(creation.ephemeral_5m_input_tokens) +
    tokenCount(creation.ephemeral_1h_input_tokens)
  );
}

/** The session id is the main transcript's file name, including subagents. */
function sessionIdFromPath(filePath: string, projectsDir: string): string {
  const rel = relative(projectsDir, filePath);
  const parts = rel.split(/[\\/]+/);
  const subagentsIndex = parts.lastIndexOf("subagents");
  // Layout: <project>/<sessionId>/subagents/<agent>.jsonl
  if (subagentsIndex >= 2) return parts[subagentsIndex - 1] ?? "unknown";
  return basename(filePath, ".jsonl");
}

interface UsageSnapshot {
  entry: TokenUsageEntry;
  completed: boolean;
  order: number;
}

function selectSnapshot(
  current: UsageSnapshot | undefined,
  candidate: UsageSnapshot,
): UsageSnapshot {
  if (!current) return candidate;

  // Qoder writes cumulative usage once per streamed block. Prefer the completed
  // response, then the largest output, and finally the latest observation.
  const replace =
    candidate.completed !== current.completed
      ? candidate.completed
      : candidate.entry.outputTokens !== current.entry.outputTokens
        ? candidate.entry.outputTokens > current.entry.outputTokens
        : candidate.entry.timestamp > current.entry.timestamp;
  const selected = replace ? candidate : current;
  const owner = current.order < candidate.order ? current : candidate;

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

export class QoderCnParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly configDir?: string;

  constructor(configDir?: string) {
    this.configDir = configDir;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: join(configDir ?? getQoderCnConfigDir(), "projects"),
    };
  }

  private get projectsDir(): string {
    return join(this.configDir ?? getQoderCnConfigDir(), "projects");
  }

  isInstalled(): boolean {
    return existsSync(this.projectsDir);
  }

  listSourceFiles(): string[] {
    return findJsonlFiles(this.projectsDir).sort();
  }

  async parse(): Promise<ParseResult> {
    const files = this.listSourceFiles();
    const snapshots = new Map<string, Map<string, UsageSnapshot>>();
    const sessionEvents = new Map<string, SessionEvent>();
    const latestModels = new Map<string, string>();
    let snapshotOrder = 0;
    let partial = false;
    let incomplete = false;

    for (const filePath of files) {
      const content = readFileSafe(filePath);
      if (content === null) {
        if (existsSync(filePath)) incomplete = true;
        continue;
      }

      const sessionId = sessionIdFromPath(filePath, this.projectsDir);
      const project = extractProjectFromPath(filePath, this.projectsDir);
      const fileIdentity = relative(this.projectsDir, filePath);

      for (const [lineIndex, line] of stripUtf8Bom(content)
        .split("\n")
        .entries()) {
        if (!line.trim()) continue;
        let record: JsonRecord;
        try {
          const parsed: unknown = JSON.parse(line);
          const value = asRecord(parsed);
          if (!value) throw new Error("not an object");
          record = value;
        } catch {
          partial = true;
          continue;
        }

        const timestamp = parseTimestamp(record.timestamp);
        if (!timestamp) continue;
        const type = getString(record.type);
        const message = asRecord(record.message);
        const uuid = getString(record.uuid);
        const messageId = getString(message?.id);
        const requestId =
          getString(record.requestId) ?? getString(record.request_id) ?? "";
        const anonymousId =
          uuid || messageId
            ? ""
            : createHash("sha256")
                .update(JSON.stringify([fileIdentity, lineIndex, line]))
                .digest("hex");
        const eventKey = uuid
          ? JSON.stringify(["uuid", uuid])
          : messageId
            ? JSON.stringify([
                "message",
                messageId,
                requestId,
                type,
                record.timestamp,
              ])
            : JSON.stringify(["anonymous", anonymousId]);

        if (
          !sessionEvents.has(eventKey) &&
          (type === "user" ||
            type === "assistant" ||
            type === "tool_use" ||
            type === "tool_result")
        ) {
          sessionEvents.set(eventKey, {
            sessionId,
            source: TOOL_ID,
            project,
            timestamp,
            role:
              type === "user"
                ? isHumanPromptRecord(record)
                  ? "user"
                  : "assistant"
                : "assistant",
          });
        }

        if (type !== "assistant" || !message) continue;
        const explicitModel = getString(message.model);
        if (explicitModel) latestModels.set(filePath, explicitModel);
        const model = explicitModel ?? latestModels.get(filePath) ?? "unknown";
        const usage = asRecord(message.usage);
        if (!usage) continue;

        const cacheCreationTokens = cacheCreationCount(usage);
        const entry: TokenUsageEntry = {
          sessionId,
          source: TOOL_ID,
          model,
          project,
          timestamp,
          inputTokens: tokenCount(usage.input_tokens),
          outputTokens: tokenCount(usage.output_tokens),
          // Anthropic-compatible transcripts do not report a separate
          // reasoning count. Thinking remains part of output_tokens.
          reasoningTokens: 0,
          cachedTokens: tokenCount(usage.cache_read_input_tokens),
          cacheCreationTokens,
        };
        if (hasInvalidTokenCounts(entry)) {
          partial = true;
          continue;
        }
        if (
          entry.inputTokens +
            entry.outputTokens +
            entry.cachedTokens +
            (entry.cacheCreationTokens ?? 0) ===
          0
        ) {
          // Qoder's own models can report only usage.credits. Keep the session
          // event above, but never turn credits into a fabricated token count.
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
            completed: getString(message.stop_reason) !== null,
            order: snapshotOrder++,
          }),
        );
      }
    }

    const entries: TokenUsageEntry[] = [];
    for (const requests of snapshots.values()) {
      const unidentified = requests.get("");
      if (unidentified && requests.size >= 2) {
        const identified = Array.from(requests.entries()).filter(([id]) => id);
        if (identified.length === 1) {
          entries.push(selectSnapshot(unidentified, identified[0][1]).entry);
          continue;
        }
        if (identified.length > 1) {
          entries.push(...identified.map(([, item]) => item.entry));
          continue;
        }
      }
      entries.push(...Array.from(requests.values(), (item) => item.entry));
    }

    const result: ParseResult = {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(Array.from(sessionEvents.values()), entries),
    };
    if (partial) result.partial = true;
    if (incomplete) result.incomplete = true;
    return result;
  }
}

registerParser(new QoderCnParser());
