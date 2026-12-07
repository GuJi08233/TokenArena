import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  sep,
  win32,
} from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import { hasInvalidTokenCounts } from "../domain/token-usage";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { findJsonlFiles, readFileSafe } from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  safeTimestamp,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "liveagent";
const TOOL_NAME = "LiveAgent";
const SESSION_FILENAME = "session.jsonl";

type JsonRecord = Record<string, unknown>;

interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

interface LiveAgentMeta {
  id?: unknown;
  title?: unknown;
  model?: unknown;
  provider?: unknown;
  cwd?: unknown;
  forked_from?: unknown;
  fork_seq?: unknown;
  task_id?: unknown;
  usage_in?: unknown;
  usage_cached?: unknown;
  usage_out?: unknown;
  usage_cache_write?: unknown;
  model_usage?: unknown;
  sub_usage?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

interface LiveAgentMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  authored?: unknown;
  origin?: unknown;
  sent_at?: unknown;
  usage?: unknown;
  model?: unknown;
}

interface LiveAgentLine {
  type?: unknown;
  payload?: unknown;
}

interface ParsedMessage {
  seq: number | null;
  message: LiveAgentMessage;
}

interface ParsedSession {
  filePath: string;
  sessionId: string;
  parentId: string | null;
  project: string;
  meta: LiveAgentMeta;
  messages: ParsedMessage[];
  modifiedAt: Date | null;
  hasCorruptStream: boolean;
}

interface ParsedSessionFile {
  session: ParsedSession | null;
  partial: boolean;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function getString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function tokenCount(value: unknown): number {
  if (value == null) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Number.NaN;
}

function parseTimestamp(value: unknown): Date | null {
  return safeTimestamp(value);
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}

function configuredAbsolutePath(
  value: string | undefined,
  home: string,
): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  const expanded = expandHome(raw, home);
  return isAbsolute(expanded) || win32.isAbsolute(expanded) ? expanded : null;
}

/**
 * LiveAgent delegates storage to K-brain. The environment variables are the
 * authoritative override; data-dir.json supports installations that moved the
 * default ~/.liveagent directory.
 */
export function resolveLiveAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string {
  for (const candidate of [env.LIVEAGENT_HOME, env.K_BRAIN_HOME]) {
    const resolved = configuredAbsolutePath(candidate, home);
    if (resolved) return resolved;
  }

  const defaultDir = join(home, ".liveagent");
  const pointer = readFileSafe(join(defaultDir, "data-dir.json"));
  if (pointer) {
    try {
      const parsed = asRecord(JSON.parse(stripUtf8Bom(pointer)));
      const moved = configuredAbsolutePath(
        getString(parsed?.path) ?? undefined,
        home,
      );
      if (moved && moved !== defaultDir) return moved;
    } catch {
      // A broken pointer is equivalent to no pointer.
    }
  }
  return defaultDir;
}

function modelFromLabel(label: unknown, fallback: string): string {
  const value = getString(label);
  if (!value) return fallback;
  const separator = value.lastIndexOf(" @ ");
  return (
    (separator >= 0 ? value.slice(0, separator) : value).trim() || fallback
  );
}

function emptyCounts(): TokenCounts {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cacheCreationTokens: 0,
  };
}

function usageCounts(value: unknown): TokenCounts | null {
  const usage = asRecord(value);
  if (!usage) return null;
  const details = asRecord(usage.prompt_tokens_details);
  const detailedCache = tokenCount(details?.cached_tokens);
  if (Number.isNaN(detailedCache)) return null;
  const cachedTokens =
    detailedCache > 0
      ? detailedCache
      : tokenCount(usage.prompt_cache_hit_tokens);
  const cacheCreationTokens = tokenCount(usage.prompt_cache_write_tokens);
  const promptTokens = tokenCount(usage.prompt_tokens);
  const outputTokens = tokenCount(usage.completion_tokens);
  if (
    Number.isNaN(cachedTokens) ||
    Number.isNaN(cacheCreationTokens) ||
    Number.isNaN(promptTokens) ||
    Number.isNaN(outputTokens)
  ) {
    return null;
  }

  return {
    // K-brain's prompt count includes both cache reads and cache writes.
    inputTokens: Math.max(0, promptTokens - cachedTokens - cacheCreationTokens),
    outputTokens,
    // reasoning is prose in this format, not a separate reported token count.
    reasoningTokens: 0,
    cachedTokens,
    cacheCreationTokens,
  };
}

function hasUsage(counts: TokenCounts): boolean {
  return (
    counts.inputTokens +
      counts.outputTokens +
      counts.reasoningTokens +
      counts.cachedTokens +
      counts.cacheCreationTokens >
    0
  );
}

function addCounts(
  totals: Map<string, TokenCounts>,
  model: string,
  counts: TokenCounts,
): void {
  const current = totals.get(model) ?? emptyCounts();
  current.inputTokens += counts.inputTokens;
  current.outputTokens += counts.outputTokens;
  current.reasoningTokens += counts.reasoningTokens;
  current.cachedTokens += counts.cachedTokens;
  current.cacheCreationTokens += counts.cacheCreationTokens;
  totals.set(model, current);
}

function subtractCounts(
  totals: Map<string, TokenCounts>,
  deducted: Map<string, TokenCounts>,
): void {
  for (const [model, counts] of deducted) {
    const current = totals.get(model);
    if (!current) continue;
    current.inputTokens = Math.max(0, current.inputTokens - counts.inputTokens);
    current.outputTokens = Math.max(
      0,
      current.outputTokens - counts.outputTokens,
    );
    current.reasoningTokens = Math.max(
      0,
      current.reasoningTokens - counts.reasoningTokens,
    );
    current.cachedTokens = Math.max(
      0,
      current.cachedTokens - counts.cachedTokens,
    );
    current.cacheCreationTokens = Math.max(
      0,
      current.cacheCreationTokens - counts.cacheCreationTokens,
    );
  }
}

function messageText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      const record = asRecord(part);
      return record?.type === "text" && typeof record.text === "string"
        ? record.text
        : "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

function resolveTaskRoot(
  session: ParsedSession,
  byId: ReadonlyMap<string, ParsedSession>,
): ParsedSession | undefined {
  if (!session.parentId) return undefined;
  const visited = new Set<string>([session.sessionId]);
  let currentParentId: string | null = session.parentId;
  let resolved: ParsedSession | undefined;

  while (currentParentId) {
    if (visited.has(currentParentId)) {
      break;
    }
    visited.add(currentParentId);
    const parent = byId.get(currentParentId);
    if (!parent) {
      break;
    }
    resolved = parent;
    currentParentId = parent.parentId;
  }

  return resolved;
}

function parseSessionFile(filePath: string): ParsedSessionFile | null {
  const rawContent = readFileSafe(filePath);
  if (rawContent === null) return null;
  const content = stripUtf8Bom(rawContent);

  let meta: LiveAgentMeta | null = null;
  let partial = false;
  const messages = new Map<string, ParsedMessage>();

  for (const [lineIndex, line] of content.split("\n").entries()) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      partial = true;
      continue;
    }
    const record = asRecord(parsed) as LiveAgentLine | null;
    if (!record) {
      partial = true;
      continue;
    }
    const payload = asRecord(record.payload);
    if (!payload) {
      partial = true;
      continue;
    }

    if (record.type === "session_meta") {
      if (meta) partial = true;
      meta = payload as LiveAgentMeta;
      continue;
    }
    if (!meta || record.type !== "message") continue;

    const message = asRecord(payload.message) as LiveAgentMessage | null;
    if (!message) {
      partial = true;
      continue;
    }
    const rawSeq = payload.seq;
    const seq =
      typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq >= 0
        ? rawSeq
        : null;
    const messageId = getString(message.id);
    const identity =
      seq !== null
        ? `seq:${seq}`
        : messageId
          ? `id:${messageId}`
          : `line:${lineIndex}`;
    // A rewritten file can repeat a message. The last complete row wins.
    messages.set(identity, { seq, message });
  }

  if (!meta) return { session: null, partial: true };
  const resolvedMeta = meta;
  const sessionId = getString(resolvedMeta.id) || basename(dirname(filePath));
  const forkedFrom = getString(resolvedMeta.forked_from);
  const taskId = getString(resolvedMeta.task_id);
  const parentId =
    taskId && forkedFrom && forkedFrom !== sessionId ? forkedFrom : null;
  let modifiedAt: Date | null = null;
  try {
    modifiedAt = safeTimestamp(statSync(filePath).mtime);
  } catch {
    // The content was already read successfully; a missing stat only removes
    // the final timestamp fallback.
  }

  return {
    session: {
      filePath,
      sessionId,
      parentId,
      project: extractProjectLeaf(getString(resolvedMeta.cwd)),
      meta: resolvedMeta,
      messages: Array.from(messages.values()),
      modifiedAt,
      hasCorruptStream: partial,
    },
    partial,
  };
}

export class LiveAgentParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dataDir?: string;

  constructor(dataDir?: string) {
    this.dataDir = dataDir;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: join(dataDir ?? resolveLiveAgentDir(), "sessions"),
    };
  }

  private get sessionsDir(): string {
    return join(this.dataDir ?? resolveLiveAgentDir(), "sessions");
  }

  isInstalled(): boolean {
    return existsSync(this.sessionsDir);
  }

  private sourceFiles(): string[] {
    return findJsonlFiles(this.sessionsDir)
      .filter((filePath) => {
        if (basename(filePath) !== SESSION_FILENAME) return false;
        const parts = relative(this.sessionsDir, filePath).split(sep);
        return !parts.some((part) => part.startsWith("."));
      })
      .sort();
  }

  listSourceFiles(): string[] {
    return this.sourceFiles();
  }

  async parse(): Promise<ParseResult> {
    const files = this.sourceFiles();
    const parsedSessions: ParsedSession[] = [];
    let partial = false;
    let incomplete = false;

    for (const filePath of files) {
      const parsed = parseSessionFile(filePath);
      if (!parsed) {
        if (existsSync(filePath)) incomplete = true;
        continue;
      }
      if (parsed.partial) partial = true;
      if (parsed.session) parsedSessions.push(parsed.session);
    }

    const byId = new Map(
      parsedSessions.map((session) => [session.sessionId, session]),
    );
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const sessionsWithEvents = new Set<string>();

    for (const session of parsedSessions) {
      const parent = resolveTaskRoot(session, byId);
      const sessionId = parent?.sessionId ?? session.sessionId;
      const project = parent?.project ?? session.project;
      const isTask = Boolean(session.parentId);
      const isFork = !isTask && Boolean(getString(session.meta.forked_from));
      const counted = new Map<string, TokenCounts>();
      const copied = new Map<string, TokenCounts>();
      const fallbackModel = modelFromLabel(session.meta.model, "unknown");
      const rawForkSeq = session.meta.fork_seq;
      const forkSeq = rawForkSeq == null ? null : tokenCount(rawForkSeq);
      const hasCorruptForkSeq = forkSeq !== null && Number.isNaN(forkSeq);
      if (hasCorruptForkSeq) partial = true;

      // Withhold forked sessions whose fork boundary or message stream cannot
      // be verified so copied parent usage is never uploaded double-counted.
      if (isFork && (hasCorruptForkSeq || session.hasCorruptStream)) {
        partial = true;
        continue;
      }

      let lastMessageAt: Date | null = null;
      const localEntries: TokenUsageEntry[] = [];
      const localEvents: SessionEvent[] = [];
      let forkPrefixUnverifiable = false;

      for (const { seq, message } of session.messages) {
        const copiedFromFork =
          isFork && forkSeq !== null && seq !== null && seq <= forkSeq;
        const timestamp = parseTimestamp(message.sent_at);
        if (copiedFromFork) {
          if (message.role === "assistant") {
            const counts = usageCounts(message.usage);
            if (counts) {
              addCounts(
                copied,
                modelFromLabel(message.model, fallbackModel),
                counts,
              );
            } else if (message.usage !== undefined) {
              forkPrefixUnverifiable = true;
            }
          }
          continue;
        }

        if (timestamp && (!lastMessageAt || timestamp > lastMessageAt)) {
          lastMessageAt = timestamp;
        }
        const eventTimestamp =
          timestamp ?? (message.sent_at == null ? session.modifiedAt : null);
        if (message.role === "assistant") {
          if (eventTimestamp) {
            localEvents.push({
              sessionId,
              source: TOOL_ID,
              project,
              timestamp: eventTimestamp,
              role: "assistant",
            });
          }
          if (!isTask) {
            const counts = usageCounts(message.usage);
            if (counts) {
              const model = modelFromLabel(message.model, fallbackModel);
              if (timestamp) {
                addCounts(counted, model, counts);
                if (hasUsage(counts)) {
                  localEntries.push({
                    sessionId,
                    source: TOOL_ID,
                    model,
                    project,
                    timestamp,
                    ...counts,
                  });
                }
              }
            } else if (message.usage !== undefined) {
              partial = true;
            }
          }
        } else if (
          message.role === "user" &&
          !isTask &&
          message.authored === true &&
          message.origin !== "background" &&
          messageText(message.content)
        ) {
          if (eventTimestamp) {
            localEvents.push({
              sessionId,
              source: TOOL_ID,
              project,
              timestamp: eventTimestamp,
              role: "user",
            });
          }
        }
      }

      if (forkPrefixUnverifiable) {
        partial = true;
        continue;
      }

      entries.push(...localEntries);
      if (localEvents.length > 0) {
        sessionEvents.push(...localEvents);
        sessionsWithEvents.add(sessionId);
      }

      // A task's spend is already present in its parent's sub_usage. Only its
      // activity was rolled up above; billing it again here would double count.
      if (isTask) continue;

      const totals = new Map<string, TokenCounts>();
      const modelUsage = asRecord(session.meta.model_usage);
      if (modelUsage && Object.keys(modelUsage).length > 0) {
        for (const [label, value] of Object.entries(modelUsage)) {
          const counts = usageCounts(value);
          if (!counts) {
            partial = true;
            continue;
          }
          addCounts(totals, modelFromLabel(label, fallbackModel), counts);
        }
      } else if (
        session.meta.usage_in != null ||
        session.meta.usage_out != null ||
        session.meta.usage_cached != null ||
        session.meta.usage_cache_write != null
      ) {
        const legacy = usageCounts({
          prompt_tokens: session.meta.usage_in,
          completion_tokens: session.meta.usage_out,
          prompt_cache_hit_tokens: session.meta.usage_cached,
          prompt_cache_write_tokens: session.meta.usage_cache_write,
        });
        if (!legacy) partial = true;
        else if (hasUsage(legacy)) addCounts(totals, fallbackModel, legacy);
      }

      subtractCounts(totals, copied);
      subtractCounts(totals, counted);

      const subUsage = asRecord(session.meta.sub_usage);
      for (const [label, value] of Object.entries(subUsage ?? {})) {
        const counts = usageCounts(value);
        if (!counts) {
          partial = true;
          continue;
        }
        addCounts(totals, modelFromLabel(label, fallbackModel), counts);
      }

      const residualAt =
        lastMessageAt ??
        parseTimestamp(session.meta.updated_at) ??
        parseTimestamp(session.meta.created_at) ??
        session.modifiedAt;
      for (const [model, counts] of totals) {
        if (!hasUsage(counts)) continue;
        if (!residualAt) {
          partial = true;
          continue;
        }
        const entry: TokenUsageEntry = {
          sessionId,
          source: TOOL_ID,
          model,
          project,
          timestamp: residualAt,
          ...counts,
        };
        if (!hasInvalidTokenCounts(entry)) entries.push(entry);
      }

      // Meta-only sessions (for example after compaction removed all message
      // rows) still need a timing anchor for extractSessions().
      if (
        residualAt &&
        !sessionsWithEvents.has(sessionId) &&
        entries.some((entry) => entry.sessionId === sessionId)
      ) {
        sessionEvents.push({
          sessionId,
          source: TOOL_ID,
          project,
          timestamp: residualAt,
          role: "assistant",
        });
        sessionsWithEvents.add(sessionId);
      }
    }

    const result: ParseResult = {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
    if (partial) result.partial = true;
    if (incomplete) result.incomplete = true;
    return result;
  }
}

registerParser(new LiveAgentParser());
