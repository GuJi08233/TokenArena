import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { aggregateToBuckets, roundToHalfHour } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import {
  findJsonlFiles,
  readFileSafe,
  trimTrailingSeparators,
} from "../infrastructure/fs/utils";
import { computeFileFingerprint } from "../services/parse-cache";
import { logger } from "../utils/logger";
import { registerParser } from "./registry";
import { normalizeTiming } from "./shared/antigravity-meta";
import type { FileParseCache, IParser, ToolDefinition } from "./types";

const TOOL_ID = "codex";

function getDefaultCodexDirs(env: NodeJS.ProcessEnv = process.env): {
  dataDir: string;
  archiveDir: string;
} {
  const rawHome = env.CODEX_HOME?.trim();
  const base = rawHome
    ? rawHome === "~"
      ? homedir()
      : rawHome.startsWith("~/") || rawHome.startsWith("~\\")
        ? join(homedir(), rawHome.slice(2))
        : rawHome
    : join(homedir(), ".codex");
  return {
    dataDir: join(base, "sessions"),
    archiveDir: join(base, "archived_sessions"),
  };
}

interface Usage {
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  reportedTotal: number | null;
}

interface CodexEvent {
  type: string;
  ordinal?: number;
  timestamp?: string;
  payload?: {
    type?: string;
    role?: string;
    id?: string;
    thread_id?: string;
    threadId?: string;
    forked_from_id?: string;
    forked_from_ordinal_exclusive?: number;
    started_at_ms?: number;
    item?: { type?: string };
    source?: { subagent?: { thread_spawn?: { parent_thread_id?: string } } };
    model?: string;
    cwd?: string;
    git?: { repository_url?: string };
    rate_limits?: { limit_id?: string };
    info?: {
      model?: string;
      model_name?: string;
      last_token_usage?: unknown;
      total_token_usage?: unknown;
    };
  };
}

interface TokenEvent {
  line: number;
  timestamp: Date | null;
  timestampOrder: bigint | null;
  model: string;
  signature: string;
  snapshotSource: string;
  total: Usage | null;
  last: Usage | null;
  durationMs?: number;
  ttftMs?: number;
}

interface Rollout {
  path: string;
  sessionId: string;
  threadId: string | null;
  project: string;
  parentId: string | null;
  parentConflict: boolean;
  forkOrdinalExclusive: number | null;
  maxOrdinal: number | null;
  rootTimestampOrder: bigint | null;
  latestTimestampOrder: bigint;
  minLineTimestampOrder: bigint | null;
  tokens: TokenEvent[];
  prompts: Array<{ line: number; timestamp: Date; timestampOrder: bigint }>;
}

interface Thread {
  files: Rollout[];
  timeline: TokenEvent[];
  latestTimestampOrder: bigint;
  minLineTimestampOrder: bigint | null;
  invalidTokenTimestamp: boolean;
  status: "new" | "visiting" | "done" | "deferred";
}

function safeCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

const USAGE_FIELD_NAMES = [
  "input_tokens",
  "output_tokens",
  "cached_input_tokens",
  "cache_read_input_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;

const TIMESTAMP_FRACTION_RE = /\.(\d+)(?:z|[+-]\d{2}:?\d{2})?$/i;

function readUsage(value: unknown): Usage | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  // 空对象不能遮蔽有效累计值，也不能被当成全零快照参与去重。
  if (!USAGE_FIELD_NAMES.some((name) => Object.hasOwn(fields, name)))
    return null;
  return {
    input: safeCount(fields.input_tokens),
    output: safeCount(fields.output_tokens),
    cached: safeCount(
      fields.cached_input_tokens ?? fields.cache_read_input_tokens,
    ),
    reasoning: safeCount(fields.reasoning_output_tokens),
    reportedTotal:
      typeof fields.total_tokens === "number"
        ? safeCount(fields.total_tokens)
        : null,
  };
}

function readTimestamp(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function timestampOrder(value: unknown, timestamp: Date | null): bigint | null {
  if (!timestamp) return null;
  // Date 截断到毫秒；fork 截止点必须保留 Codex 日志中的纳秒精度。
  const fraction =
    typeof value === "string"
      ? (value.match(TIMESTAMP_FRACTION_RE)?.[1] ?? "")
      : "";
  const remainder = fraction.slice(3, 9).padEnd(6, "0");
  return BigInt(timestamp.getTime()) * 1_000_000n + BigInt(remainder);
}

function readId(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function filenameThreadId(path: string): string | null {
  return (
    basename(path).match(
      /([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\.jsonl$/i,
    )?.[1] ?? null
  );
}

/**
 * The last two path segments of a Git remote, minus a `.git` suffix, as the
 * old `/([^/]+\/[^/]+?)(?:\.git)?$/` match produced them: project names key
 * uploaded buckets, so a remote without credentials keeps its name. That
 * pattern backtracked quadratically on a long remote without a slash.
 */
function repositorySlug(repositoryUrl: string) {
  // Credentials in the authority, as in `https://user:token@host/repo.git`,
  // became part of the name of a repository at the host root, and raw project
  // mode uploads that name.
  const remote = repositoryUrl.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i,
    "$1",
  );
  const lastSlash = remote.lastIndexOf("/");
  if (lastSlash <= 0 || lastSlash === remote.length - 1) return null;

  const owner = remote.slice(
    remote.lastIndexOf("/", lastSlash - 1) + 1,
    lastSlash,
  );
  if (!owner) return null;

  const name = remote.slice(lastSlash + 1);
  return `${owner}/${name.length > 4 && name.endsWith(".git") ? name.slice(0, -4) : name}`;
}

export function resolveCodexProject(payload?: CodexEvent["payload"]): string {
  const repositoryUrl = payload?.git?.repository_url;
  if (typeof repositoryUrl === "string" && repositoryUrl) {
    const slug = repositorySlug(repositoryUrl);
    if (slug) return slug;
  }
  const normalized =
    typeof payload?.cwd === "string"
      ? trimTrailingSeparators(payload.cwd.replace(/\\/g, "/"))
      : "";
  return normalized?.split("/").filter(Boolean).pop() || "unknown";
}

interface ReadRolloutResult {
  rollout: Rollout | null;
  partial: boolean;
  incomplete: boolean;
}

function isAllNullBytes(content: string): boolean {
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) !== 0) return false;
  }
  return content.length > 0;
}

function formatFileSummary(paths: string[]): string {
  if (paths.length === 0) return "";
  const preview = paths.slice(0, 2).map((path) => basename(path));
  const extra = paths.length > 2 ? `, +${paths.length - 2} more` : "";
  return ` (${preview.join(", ")}${extra})`;
}

function readRollout(path: string): ReadRolloutResult {
  const rawContent = readFileSafe(path);
  if (rawContent === null) {
    const missing = !existsSync(path);
    return { rollout: null, partial: !missing, incomplete: !missing };
  }
  const content = rawContent.startsWith("\uFEFF")
    ? rawContent.slice(1)
    : rawContent;
  if (!content) {
    return { rollout: null, partial: false, incomplete: false };
  }
  if (isAllNullBytes(content)) {
    logger.warn(
      `Codex rollout contains only NUL bytes; skipping ${basename(path)}`,
    );
    return { rollout: null, partial: false, incomplete: false };
  }
  const tokens: TokenEvent[] = [];
  const prompts: Rollout["prompts"] = [];
  let rootMeta: CodexEvent | null = null;
  let model = "unknown";
  let latestTimestampOrder = 0n;
  let minLineTimestampOrder: bigint | null = null;
  let line = 0;
  let maxOrdinal: number | null = null;
  let start = 0;
  let partial = false;
  const contentLength = content.length;
  // Lightweight per-rollout request timer modeled on cc-switch's RequestTimer.
  let lastBoundaryMs: number | null = null;
  let lastTokenCountMs: number | null = null;
  let requestStartMs: number | null = null;
  let lastModelOutputMs: number | null = null;
  let toolOutputAfterModelOutputMs: number | null = null;
  let usageRecordEndMs: number | null = null;
  let firstOutputMs: number | null = null;
  const SAME_FLUSH_SLACK_MS = 100;

  while (start <= contentLength) {
    const newlineIndex = content.indexOf("\n", start);
    const end = newlineIndex === -1 ? contentLength : newlineIndex;
    const text = content.slice(start, end);
    start = newlineIndex === -1 ? contentLength + 1 : newlineIndex + 1;
    line++;
    if (!text.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        partial = true;
        continue;
      }
      const event = parsed as CodexEvent;
      if (
        typeof event.ordinal === "number" &&
        Number.isSafeInteger(event.ordinal) &&
        event.ordinal >= 0 &&
        (maxOrdinal === null || event.ordinal > maxOrdinal)
      ) {
        maxOrdinal = event.ordinal;
      }
      const timestamp = readTimestamp(event.timestamp);
      const tsMs = timestamp ? timestamp.getTime() : null;
      const order = timestampOrder(event.timestamp, timestamp);
      if (order !== null) {
        if (order > latestTimestampOrder) latestTimestampOrder = order;
        if (minLineTimestampOrder === null || order < minLineTimestampOrder)
          minLineTimestampOrder = order;
      }
      if (event.type === "session_meta" && !rootMeta) rootMeta = event;
      if (event.type === "turn_context") {
        model =
          readId(event.payload?.model) ||
          readId(event.payload?.info?.model) ||
          model;
        if (timestamp && order !== null)
          prompts.push({ line, timestamp, timestampOrder: order });
        if (tsMs !== null) {
          lastBoundaryMs =
            lastBoundaryMs === null ? tsMs : Math.max(lastBoundaryMs, tsMs);
        }
      } else if (event.type === "token_usage_record" && tsMs !== null) {
        usageRecordEndMs = tsMs;
      } else if (event.type === "response_item" && tsMs !== null) {
        const itemType = event.payload?.type ?? "";
        if (itemType === "message") {
          if (event.payload?.role === "assistant") {
            const trailsTokenCount =
              requestStartMs === null &&
              lastTokenCountMs !== null &&
              tsMs - lastTokenCountMs <= SAME_FLUSH_SLACK_MS;
            if (!trailsTokenCount) {
              requestStartMs ??= lastBoundaryMs;
              lastModelOutputMs = tsMs;
              toolOutputAfterModelOutputMs = null;
            }
          } else {
            lastBoundaryMs =
              lastBoundaryMs === null ? tsMs : Math.max(lastBoundaryMs, tsMs);
          }
        } else if (itemType === "reasoning" || itemType.endsWith("_call")) {
          const trailsTokenCount =
            requestStartMs === null &&
            lastTokenCountMs !== null &&
            tsMs - lastTokenCountMs <= SAME_FLUSH_SLACK_MS;
          if (!trailsTokenCount) {
            requestStartMs ??= lastBoundaryMs;
            lastModelOutputMs = tsMs;
            toolOutputAfterModelOutputMs = null;
          }
        } else if (itemType.endsWith("_output")) {
          lastBoundaryMs =
            lastBoundaryMs === null ? tsMs : Math.max(lastBoundaryMs, tsMs);
          if (lastModelOutputMs !== null) {
            toolOutputAfterModelOutputMs = tsMs;
          }
        }
      } else if (event.type === "event_msg") {
        const msgType = event.payload?.type;
        if (msgType === "task_started" || msgType === "turn_aborted") {
          requestStartMs = null;
          lastModelOutputMs = null;
          toolOutputAfterModelOutputMs = null;
          usageRecordEndMs = null;
          firstOutputMs = null;
          if (tsMs !== null) {
            lastBoundaryMs =
              lastBoundaryMs === null ? tsMs : Math.max(lastBoundaryMs, tsMs);
          }
        } else if (msgType === "item_completed") {
          const itemType = event.payload?.item?.type;
          const startedAt = event.payload?.started_at_ms;
          if (
            (itemType === "Reasoning" || itemType === "AgentMessage") &&
            typeof startedAt === "number" &&
            Number.isFinite(startedAt)
          ) {
            firstOutputMs =
              firstOutputMs === null
                ? startedAt
                : Math.min(firstOutputMs, startedAt);
          }
        }
      }

      if (event.type !== "event_msg" || event.payload?.type !== "token_count")
        continue;
      const info = event.payload.info;
      if (!info) continue;
      const total = readUsage(info.total_token_usage);
      const last = readUsage(info.last_token_usage);
      if (!total && !last) continue;
      model =
        readId(info.model) ||
        readId(info.model_name) ||
        readId(event.payload.model) ||
        model;

      const reqStart = requestStartMs ?? lastBoundaryMs;
      const reqEnd =
        usageRecordEndMs ??
        (toolOutputAfterModelOutputMs !== null ? lastModelOutputMs : tsMs);
      const timing =
        reqStart !== null && reqEnd !== null
          ? normalizeTiming(
              reqEnd - reqStart,
              firstOutputMs !== null ? firstOutputMs - reqStart : undefined,
              true,
            )
          : {};
      if (tsMs !== null) {
        lastTokenCountMs = tsMs;
        lastBoundaryMs =
          lastBoundaryMs === null ? tsMs : Math.max(lastBoundaryMs, tsMs);
      }
      requestStartMs = null;
      lastModelOutputMs = null;
      toolOutputAfterModelOutputMs = null;
      usageRecordEndMs = null;
      firstOutputMs = null;

      tokens.push({
        line,
        timestamp,
        timestampOrder: order,
        model,
        total,
        last,
        signature: JSON.stringify([total, last]),
        snapshotSource: readId(event.payload.rate_limits?.limit_id) || "",
        ...(timing.durationMs !== undefined
          ? { durationMs: timing.durationMs }
          : {}),
        ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
      });
    } catch {
      // 活跃日志的末行可能尚未写完；标记 partial 避免写入缓存或覆盖远端快照。
      partial = true;
    }
  }
  const meta = rootMeta?.payload;
  const threadId =
    readId(meta?.id) || readId(meta?.thread_id) || readId(meta?.threadId);
  const forkedFrom = readId(meta?.forked_from_id);
  const spawnedFrom = readId(
    meta?.source?.subagent?.thread_spawn?.parent_thread_id,
  );
  return {
    rollout: {
      path,
      threadId,
      sessionId: threadId ? `codex:${threadId}` : `codex-file:${path}`,
      project: resolveCodexProject(meta),
      parentId: forkedFrom || spawnedFrom,
      parentConflict: Boolean(
        forkedFrom && spawnedFrom && forkedFrom !== spawnedFrom,
      ),
      forkOrdinalExclusive:
        typeof meta?.forked_from_ordinal_exclusive === "number" &&
        Number.isSafeInteger(meta.forked_from_ordinal_exclusive) &&
        meta.forked_from_ordinal_exclusive > 0
          ? meta.forked_from_ordinal_exclusive
          : null,
      maxOrdinal,
      rootTimestampOrder: timestampOrder(
        rootMeta?.timestamp,
        readTimestamp(rootMeta?.timestamp),
      ),
      latestTimestampOrder,
      minLineTimestampOrder,
      tokens,
      prompts,
    },
    partial,
    incomplete: false,
  };
}

function matchingReplayPrefix(
  tokens: TokenEvent[],
  history: TokenEvent[],
): number {
  let offset = 0;
  let matched = 0;
  // 子线程可能只复制父历史的一个子序列；首次不匹配后全部视为新事件。
  for (const token of tokens) {
    while (
      offset < history.length &&
      (history[offset].signature !== token.signature ||
        // 缺少累计值时，相同用量不能证明回放；还必须对应同一时刻和模型。
        (!token.total &&
          (token.timestampOrder === null ||
            token.timestampOrder !== history[offset].timestampOrder ||
            token.model !== history[offset].model)))
    )
      offset++;
    if (offset === history.length) break;
    offset++;
    matched++;
  }
  return matched;
}

function usageDelta(current: Usage, previous: Usage | null): Usage {
  return {
    input: Math.max(0, current.input - (previous?.input ?? 0)),
    output: Math.max(0, current.output - (previous?.output ?? 0)),
    cached: Math.max(0, current.cached - (previous?.cached ?? 0)),
    reasoning: Math.max(0, current.reasoning - (previous?.reasoning ?? 0)),
    reportedTotal: null,
  };
}

function highWater(previous: Usage | null, current: Usage): Usage {
  return {
    input: Math.max(previous?.input ?? 0, current.input),
    output: Math.max(previous?.output ?? 0, current.output),
    cached: Math.max(previous?.cached ?? 0, current.cached),
    reasoning: Math.max(previous?.reasoning ?? 0, current.reasoning),
    reportedTotal: null,
  };
}

interface CachedCodexTokenEvent {
  line: number;
  timestampMs: number | null;
  timestampOrder: string | null;
  model: string;
  signature: string;
  snapshotSource: string;
  total: Usage | null;
  last: Usage | null;
  durationMs?: number;
  ttftMs?: number;
}

interface CachedCodexRollout {
  path: string;
  sessionId: string;
  threadId: string | null;
  project: string;
  parentId: string | null;
  parentConflict: boolean;
  forkOrdinalExclusive: number | null;
  maxOrdinal: number | null;
  rootTimestampOrder: string | null;
  latestTimestampOrder: string;
  minLineTimestampOrder: string | null;
  tokens: CachedCodexTokenEvent[];
  prompts: Array<{ line: number; timestampMs: number; timestampOrder: string }>;
}

function serializeRollout(rollout: Rollout): CachedCodexRollout {
  return {
    path: rollout.path,
    sessionId: rollout.sessionId,
    threadId: rollout.threadId,
    project: rollout.project,
    parentId: rollout.parentId,
    parentConflict: rollout.parentConflict,
    forkOrdinalExclusive: rollout.forkOrdinalExclusive,
    maxOrdinal: rollout.maxOrdinal,
    rootTimestampOrder:
      rollout.rootTimestampOrder !== null
        ? rollout.rootTimestampOrder.toString()
        : null,
    latestTimestampOrder: rollout.latestTimestampOrder.toString(),
    minLineTimestampOrder:
      rollout.minLineTimestampOrder !== null
        ? rollout.minLineTimestampOrder.toString()
        : null,
    tokens: rollout.tokens.map((token) => ({
      line: token.line,
      timestampMs: token.timestamp ? token.timestamp.getTime() : null,
      timestampOrder:
        token.timestampOrder !== null ? token.timestampOrder.toString() : null,
      model: token.model,
      signature: token.signature,
      snapshotSource: token.snapshotSource,
      total: token.total,
      last: token.last,
      ...(token.durationMs !== undefined
        ? { durationMs: token.durationMs }
        : {}),
      ...(token.ttftMs !== undefined ? { ttftMs: token.ttftMs } : {}),
    })),
    prompts: rollout.prompts.map((prompt) => ({
      line: prompt.line,
      timestampMs: prompt.timestamp.getTime(),
      timestampOrder: prompt.timestampOrder.toString(),
    })),
  };
}

function deserializeRollout(cached: CachedCodexRollout): Rollout {
  return {
    path: cached.path,
    sessionId: cached.sessionId,
    threadId: cached.threadId,
    project: cached.project,
    parentId: cached.parentId,
    parentConflict: cached.parentConflict,
    forkOrdinalExclusive: cached.forkOrdinalExclusive,
    maxOrdinal: cached.maxOrdinal,
    rootTimestampOrder:
      cached.rootTimestampOrder !== null
        ? BigInt(cached.rootTimestampOrder)
        : null,
    latestTimestampOrder: BigInt(cached.latestTimestampOrder),
    minLineTimestampOrder:
      cached.minLineTimestampOrder !== null
        ? BigInt(cached.minLineTimestampOrder)
        : null,
    tokens: cached.tokens.map((token) => ({
      line: token.line,
      timestamp:
        token.timestampMs !== null ? new Date(token.timestampMs) : null,
      timestampOrder:
        token.timestampOrder !== null ? BigInt(token.timestampOrder) : null,
      model: token.model,
      signature: token.signature,
      snapshotSource: token.snapshotSource,
      total: token.total,
      last: token.last,
      ...(token.durationMs !== undefined
        ? { durationMs: token.durationMs }
        : {}),
      ...(token.ttftMs !== undefined ? { ttftMs: token.ttftMs } : {}),
    })),
    prompts: cached.prompts.map((prompt) => ({
      line: prompt.line,
      timestamp: new Date(prompt.timestampMs),
      timestampOrder: BigInt(prompt.timestampOrder),
    })),
  };
}

export class CodexParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly explicitDataDirs?: string[];

  constructor(dataDir?: string, archiveDir?: string) {
    if (dataDir !== undefined) {
      this.explicitDataDirs = archiveDir ? [dataDir, archiveDir] : [dataDir];
      this.tool = { id: TOOL_ID, name: "Codex CLI", dataDir };
    } else {
      const defaults = getDefaultCodexDirs();
      this.tool = { id: TOOL_ID, name: "Codex CLI", dataDir: defaults.dataDir };
    }
  }

  private getDataDirs(): string[] {
    if (this.explicitDataDirs) return this.explicitDataDirs;
    const { dataDir, archiveDir } = getDefaultCodexDirs();
    return [dataDir, archiveDir];
  }

  isInstalled(): boolean {
    return this.getDataDirs().some((directory) => existsSync(directory));
  }

  /** The same list `parse()` reads, so the two can never drift apart. */
  listSourceFiles(): string[] {
    return [...new Set(this.getDataDirs().flatMap(findJsonlFiles))].sort();
  }

  async parse(): Promise<ParseResult> {
    return this.runParse();
  }

  async parseWithFileCache(fileCache: FileParseCache): Promise<ParseResult> {
    return this.runParse(fileCache);
  }

  private async runParse(fileCache?: FileParseCache): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const threads = new Map<string, Thread>();
    const threadIndex = new Map<string, Thread>();
    const files = this.listSourceFiles();
    const activeCacheKeys = fileCache ? new Set<string>(files) : null;
    let partial = false;
    let incomplete = false;
    const partialFiles: string[] = [];
    const incompleteFiles: string[] = [];

    for (const path of files) {
      let file: Rollout | null = null;
      if (fileCache) {
        const fingerprint = computeFileFingerprint(path);
        const cached = fileCache.get<CachedCodexRollout>(path, fingerprint);
        if (cached) {
          file = deserializeRollout(cached);
        } else {
          const read = readRollout(path);
          if (read.partial) {
            partial = true;
            partialFiles.push(path);
          }
          if (read.incomplete) {
            incomplete = true;
            incompleteFiles.push(path);
          }
          file = read.rollout;
          if (file && !read.partial && !read.incomplete) {
            fileCache.set(path, fingerprint, serializeRollout(file));
          }
        }
      } else {
        const read = readRollout(path);
        if (read.partial) {
          partial = true;
          partialFiles.push(path);
        }
        if (read.incomplete) {
          incomplete = true;
          incompleteFiles.push(path);
        }
        file = read.rollout;
      }
      if (!file) continue;
      let thread = threads.get(file.sessionId);
      if (!thread) {
        thread = {
          files: [],
          timeline: [],
          latestTimestampOrder: 0n,
          minLineTimestampOrder: null,
          invalidTokenTimestamp: false,
          status: "new",
        };
        threads.set(file.sessionId, thread);
      }
      thread.files.push(file);
      if (file.latestTimestampOrder > thread.latestTimestampOrder)
        thread.latestTimestampOrder = file.latestTimestampOrder;
      if (
        file.minLineTimestampOrder !== null &&
        (thread.minLineTimestampOrder === null ||
          file.minLineTimestampOrder < thread.minLineTimestampOrder)
      )
        thread.minLineTimestampOrder = file.minLineTimestampOrder;
      thread.invalidTokenTimestamp ||= file.tokens.some(
        (token) => !token.timestamp,
      );
      if (file.threadId) threadIndex.set(file.threadId, thread);
      const rolloutId = filenameThreadId(path);
      if (rolloutId) threadIndex.set(rolloutId, thread);
    }

    if (fileCache && activeCacheKeys) {
      fileCache.prune(activeCacheKeys);
    }

    const processThread = (thread: Thread): boolean => {
      if (thread.status !== "new") return thread.status === "done";
      thread.status = "visiting";
      const threadEntries: TokenUsageEntry[] = [];
      const threadEvents: SessionEvent[] = [];
      let cumulative: Usage | null = null;
      const eventKeys = new Set<string>();
      thread.files.sort((left, right) => {
        const firstTime = (file: Rollout) =>
          file.tokens.find((token) => token.timestampOrder !== null)
            ?.timestampOrder ??
          file.rootTimestampOrder ??
          0n;
        const leftTime = firstTime(left);
        const rightTime = firstTime(right);
        return leftTime < rightTime
          ? -1
          : leftTime > rightTime
            ? 1
            : left.path.localeCompare(right.path);
      });

      for (const file of thread.files) {
        let parentPrefix = 0;
        if (file.parentConflict || file.parentId) {
          const parent = file.parentId
            ? threadIndex.get(file.parentId)
            : undefined;
          const cutoff = file.rootTimestampOrder;
          // fork 元数据带有 forked_from_ordinal_exclusive 时，按父线程记录的
          // ordinal 核验覆盖范围；ordinal 允许跳号，也可能分布在多个 rollout 文件。
          // 无 ordinal 时，用户可能在父会话结束数秒、数小时甚至数天后才发起 fork，
          // 只要父线程本身可完整解析，按 cutoff 过滤父时间线即可精确剥离重放前缀。
          const parentMaxOrdinal = parent
            ? parent.files.reduce<number | null>(
                (max, rollout) =>
                  rollout.maxOrdinal !== null &&
                  (max === null || rollout.maxOrdinal > max)
                    ? rollout.maxOrdinal
                    : max,
                null,
              )
            : null;
          const coverageOk = parent
            ? file.forkOrdinalExclusive !== null && parentMaxOrdinal !== null
              ? parentMaxOrdinal >= file.forkOrdinalExclusive - 1
              : cutoff !== null
            : false;
          if (
            file.parentConflict ||
            !parent ||
            parent === thread ||
            cutoff === null ||
            !processThread(parent) ||
            parent.invalidTokenTimestamp ||
            !coverageOk
          ) {
            logger.warn(
              "Codex fork replay could not be verified; skipping " +
                basename(file.path),
            );
            thread.status = "deferred";
            return false;
          }
          parentPrefix = matchingReplayPrefix(
            file.tokens,
            parent.timeline.filter(
              (token) =>
                token.timestampOrder !== null && token.timestampOrder <= cutoff,
            ),
          );
        }

        // 同一逻辑线程的新 rollout 才可能重放旧文件；缺少身份的文件互不去重。
        const ownPrefix = matchingReplayPrefix(file.tokens, thread.timeline);
        const replayPrefix = Math.max(parentPrefix, ownPrefix);
        const replayEndLine = file.tokens[replayPrefix - 1]?.line ?? -1;
        const snapshots = new Map<string, string>();
        const lastOnlyEvents = new Set<string>();
        let previousSignature: string | null = null;
        const addEvent = (
          timestamp: Date,
          order: bigint,
          role: SessionEvent["role"],
        ) => {
          const key = `${role}|${order.toString()}`;
          if (eventKeys.has(key)) return;
          eventKeys.add(key);
          threadEvents.push({
            sessionId: file.sessionId,
            source: TOOL_ID,
            project: file.project,
            timestamp,
            role,
          });
        };
        for (const prompt of file.prompts) {
          if (prompt.line > replayEndLine)
            addEvent(prompt.timestamp, prompt.timestampOrder, "user");
        }

        for (const [index, token] of file.tokens.entries()) {
          if (!token.timestamp || token.timestampOrder === null) continue;
          const duplicate = token.total
            ? snapshots.get(token.snapshotSource) === token.signature ||
              previousSignature === token.signature
            : lastOnlyEvents.has(
                token.model +
                  "|" +
                  token.timestampOrder.toString() +
                  "|" +
                  token.signature,
              );
          if (token.total) snapshots.set(token.snapshotSource, token.signature);
          else
            lastOnlyEvents.add(
              token.model +
                "|" +
                token.timestampOrder.toString() +
                "|" +
                token.signature,
            );
          previousSignature = token.signature;

          const usage =
            token.last ??
            (token.total ? usageDelta(token.total, cumulative) : null);
          // 累计值贯穿模型和限额来源；有 last 时仍推进高水位，重放也不例外。
          if (token.total) cumulative = highWater(cumulative, token.total);
          if (!usage || duplicate || index < replayPrefix) continue;
          addEvent(token.timestamp, token.timestampOrder, "assistant");
          const cachedTokens = Math.min(usage.cached, usage.input);
          const reasoningTokens = Math.min(usage.reasoning, usage.output);
          if (usage.input === 0 && usage.output === 0) continue;
          threadEntries.push({
            sessionId: file.sessionId,
            source: TOOL_ID,
            model: token.model,
            project: file.project,
            timestamp: token.timestamp,
            inputTokens: usage.input - cachedTokens,
            outputTokens: usage.output - reasoningTokens,
            reasoningTokens,
            cachedTokens,
            ...(token.durationMs !== undefined
              ? { durationMs: token.durationMs, timingEstimated: true }
              : {}),
            ...(token.ttftMs !== undefined ? { ttftMs: token.ttftMs } : {}),
          });
        }
        for (let index = ownPrefix; index < file.tokens.length; index++)
          thread.timeline.push(file.tokens[index]);
      }
      for (const entry of threadEntries) entries.push(entry);
      for (const event of threadEvents) sessionEvents.push(event);
      thread.status = "done";
      return true;
    };

    const deferred: Thread[] = [];
    for (const thread of threads.values()) {
      if (!processThread(thread)) deferred.push(thread);
    }

    if (deferred.length === 0) {
      const failureReason = incomplete
        ? `unreadable rollout file(s)${formatFileSummary(incompleteFiles)}`
        : partial
          ? `malformed or incomplete JSONL line(s)${formatFileSummary(partialFiles)}`
          : undefined;
      return {
        buckets: aggregateToBuckets(entries),
        sessions: extractSessions(sessionEvents, entries),
        ...(partial ? { partial: true } : {}),
        ...(incomplete ? { incomplete: true } : {}),
        ...(failureReason ? { failureReason } : {}),
      };
    }

    // One fork that could not be verified used to mark the whole source
    // incomplete, which withheld every Codex bucket on every sync until the
    // file went away. Withhold only what it could add to: every model and
    // half hour it has tokens in, across projects, because the disabled
    // project mode uploads all projects under one key. A session that lost an
    // entry is held back too, so a partial total cannot overwrite its own.
    const withheldKey = (model: string, timestamp: Date) =>
      `${model}|${roundToHalfHour(timestamp).toISOString()}`;
    const withheldKeys = new Set<string>();
    const deferredFileNames: string[] = [];
    for (const thread of deferred) {
      for (const file of thread.files) {
        const name = file.path.split(/[\\/]/).pop();
        if (name && deferredFileNames.length < 2) {
          deferredFileNames.push(name);
        }
        for (const token of file.tokens) {
          if (token.timestamp) {
            withheldKeys.add(withheldKey(token.model, token.timestamp));
          }
        }
      }
    }

    const keptEntries = entries.filter(
      (entry) => !withheldKeys.has(withheldKey(entry.model, entry.timestamp)),
    );
    const withheldSessionIds = new Set(
      entries
        .filter((entry) =>
          withheldKeys.has(withheldKey(entry.model, entry.timestamp)),
        )
        .map((entry) => entry.sessionId),
    );
    const deferredSummary =
      deferredFileNames.length > 0 ? ` (${deferredFileNames.join(", ")})` : "";
    const failureReason = `${deferred.length} unverified fork rollout(s) skipped${deferredSummary}`;

    return {
      buckets: aggregateToBuckets(keptEntries),
      sessions: extractSessions(
        sessionEvents.filter(
          (event) => !withheldSessionIds.has(event.sessionId),
        ),
        keptEntries.filter((entry) => !withheldSessionIds.has(entry.sessionId)),
      ),
      partial: true,
      ...(incomplete ? { incomplete: true } : {}),
      failureReason,
    };
  }
}

registerParser(new CodexParser());
