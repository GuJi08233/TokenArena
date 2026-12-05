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
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { computeWalDbFingerprint } from "../services/parse-cache";
import { registerParser } from "./registry";
import {
  type AntigravityConversationSummary,
  computeAntigravityStepTiming,
  extractAntigravityGeneratorTiming,
  extractAntigravityStepTimestamps,
  loadAntigravitySummaries,
  resolveSummaryProject,
} from "./shared/antigravity-meta";
import {
  decodeProtobuf,
  getProtobufBytes,
  getProtobufMessage,
  getProtobufString,
  getProtobufVarint,
  ProtobufDecodeError,
  type ProtobufField,
} from "./shared/protobuf";
import type {
  FileParseCache,
  IParser,
  ParseCacheInputs,
  ToolDefinition,
} from "./types";

const TOOL_ID = "antigravity";
const TOOL_NAME = "Antigravity";
const CHANNELS = [
  { directory: "antigravity", namespace: "" },
  { directory: "antigravity-insiders", namespace: "insiders-" },
] as const;
const MODEL_FIELDS = [19, 21, 22] as const;

type Row = Record<string, unknown>;

interface GeneratorRow extends Row {
  idx: unknown;
  data: unknown;
}

interface StepRow extends Row {
  idx: unknown;
  metadata: unknown;
}

interface TrajectoryMetadataRow extends Row {
  data: unknown;
}

interface TrajectoryParentLink {
  parentStem?: string;
  rootStem?: string;
}

interface DatabaseSource {
  dbPath: string;
  stem: string;
  sessionId: string;
  namespace: string;
}

interface DiscoveryResult {
  sources: DatabaseSource[];
  incomplete: boolean;
}

export interface AntigravityParserOptions {
  homeDir?: string;
  queryRows?: SqliteQueryRows;
}

export function getAntigravityConversationDirs(homeDir = homedir()): string[] {
  return CHANNELS.map(({ directory }) =>
    join(homeDir, ".gemini", directory, "conversations"),
  );
}

/** Keep Gemini model IDs stable across single-letter deployment suffixes. */
export function normalizeAntigravityModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed) return "unknown";
  return /^gemini-.+-[a-z]$/i.test(trimmed)
    ? trimmed.replace(/-[a-z]$/i, "")
    : trimmed;
}

function toBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(trimmed)) {
      return null;
    }
    return Buffer.from(trimmed, "hex");
  }
  return null;
}

function toIndex(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "bigint") {
    return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : null;
  }
  return null;
}

function tokenCount(value: bigint | undefined): number {
  if (value === undefined) return 0;
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProtobufDecodeError("token count is out of range");
  }
  return Number(value);
}

function parseTimestamp(fields: readonly ProtobufField[]): Date | null {
  const timestamp = getProtobufMessage(fields, 1);
  if (!timestamp) return null;

  const maybeSeconds = getProtobufVarint(timestamp, 1);
  const maybeNanos = getProtobufVarint(timestamp, 2);
  if (maybeSeconds === undefined && maybeNanos === undefined) return null;

  const rawSeconds = maybeSeconds ?? 0n;
  const nanos = maybeNanos ?? 0n;
  if (nanos < 0n || nanos > 999999999n) {
    throw new ProtobufDecodeError("timestamp nanos are out of range");
  }

  const signBit = 1n << 63n;
  const seconds = rawSeconds >= signBit ? rawSeconds - (1n << 64n) : rawSeconds;
  const millis = seconds * 1000n + nanos / 1_000_000n;
  if (millis < -8_640_000_000_000_000n || millis > 8_640_000_000_000_000n) {
    return null;
  }

  const date = new Date(Number(millis));
  return Number.isNaN(date.getTime()) ? null : date;
}

interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cachedTokens: number;
  responseId?: string;
}

function parseUsage(fields: readonly ProtobufField[]): Usage {
  return {
    // Antigravity reports fresh input separately from both cache categories.
    inputTokens: tokenCount(getProtobufVarint(fields, 2)),
    // Output already includes thinking, so reasoningTokens remains zero.
    outputTokens: tokenCount(getProtobufVarint(fields, 3)),
    cacheCreationTokens: tokenCount(getProtobufVarint(fields, 4)),
    cachedTokens: tokenCount(getProtobufVarint(fields, 5)),
    responseId: getProtobufString(fields, 11)?.trim() || undefined,
  };
}

function generatorIndex(fields: readonly ProtobufField[]): number | undefined {
  const generator = getProtobufMessage(fields, 20);
  if (!generator) return undefined;
  // Proto3 omits scalar fields equal to default 0, so a present generator
  // reference (field 20) without field 3 targets gen_metadata.idx = 0.
  const value = getProtobufVarint(generator, 3) ?? 0n;
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProtobufDecodeError("generator index is out of range");
  }
  return Number(value);
}

function readModel(
  generators: ReadonlyMap<number, unknown>,
  index: number | undefined,
  markPartial: () => void,
): string {
  if (index === undefined || !generators.has(index)) return "unknown";
  const bytes = toBytes(generators.get(index));
  if (!bytes) {
    markPartial();
    return "unknown";
  }

  try {
    const request = getProtobufMessage(decodeProtobuf(bytes), 1);
    if (!request) return "unknown";
    for (const fieldNumber of MODEL_FIELDS) {
      try {
        const model = getProtobufString(request, fieldNumber)?.trim();
        if (model) return normalizeAntigravityModel(model);
      } catch {
        // A malformed higher-priority model field must not hide a valid fallback.
        markPartial();
      }
    }
  } catch {
    markPartial();
  }
  return "unknown";
}

function usageTotal(entry: TokenUsageEntry): number {
  return (
    entry.inputTokens +
    entry.outputTokens +
    entry.reasoningTokens +
    entry.cachedTokens +
    (entry.cacheCreationTokens ?? 0)
  );
}

function parseTrajectoryLink(
  rows: TrajectoryMetadataRow[],
  selfStem: string,
  markPartial: () => void,
): TrajectoryParentLink {
  const link: TrajectoryParentLink = {};

  for (const row of rows) {
    if (!row || typeof row !== "object") {
      markPartial();
      continue;
    }

    const bytes = toBytes(row.data);
    if (!bytes) {
      if (row.data !== null && row.data !== undefined) markPartial();
      continue;
    }

    try {
      const fields = decodeProtobuf(bytes);
      // Field 5 holds parent_cascade_id and field 6 holds root_cascade_id.
      const parentStem = getProtobufString(fields, 5)?.trim();
      const rootStem = getProtobufString(fields, 6)?.trim();
      if (parentStem && parentStem !== selfStem) {
        link.parentStem = parentStem;
      }
      if (rootStem && rootStem !== selfStem) {
        link.rootStem = rootStem;
      }
    } catch {
      markPartial();
    }
  }

  return link;
}

function resolveRootStem(
  stem: string,
  knownStems: ReadonlySet<string>,
  links: ReadonlyMap<string, TrajectoryParentLink>,
  cache: Map<string, string>,
): string {
  const cached = cache.get(stem);
  if (cached) return cached;

  const path: string[] = [];
  const positions = new Map<string, number>();
  let current = stem;
  let root = current;

  while (true) {
    const cachedRoot = cache.get(current);
    if (cachedRoot) {
      root = cachedRoot;
      break;
    }

    const position = positions.get(current);
    if (position !== undefined) {
      root = path.slice(position).sort()[0] ?? current;
      break;
    }

    positions.set(current, path.length);
    path.push(current);

    const link = links.get(current);
    const next =
      link?.parentStem && knownStems.has(link.parentStem)
        ? link.parentStem
        : link?.rootStem && knownStems.has(link.rootStem)
          ? link.rootStem
          : undefined;
    if (!next) {
      root = current;
      break;
    }

    current = next;
  }

  for (const id of path) {
    cache.set(id, root);
  }

  return root;
}

function discoverDatabases(homeDir: string): DiscoveryResult {
  const sources: DatabaseSource[] = [];
  let incomplete = false;

  for (const { directory, namespace } of CHANNELS) {
    const conversationsDir = join(
      homeDir,
      ".gemini",
      directory,
      "conversations",
    );
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(conversationsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") incomplete = true;
      continue;
    }

    entries.sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".db")) continue;
      const stem = entry.name.slice(0, -3) || entry.name;
      sources.push({
        dbPath: join(conversationsDir, entry.name),
        stem,
        sessionId: `${namespace}${stem}`,
        namespace,
      });
    }
  }

  return { sources, incomplete };
}

interface CachedAntigravityEntry {
  key: string;
  sessionId: string;
  model: string;
  project: string;
  timestampMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  durationMs?: number;
  ttftMs?: number;
  timingEstimated?: boolean;
}

interface CachedAntigravityDbData {
  entries: CachedAntigravityEntry[];
  link: TrajectoryParentLink;
}

export class AntigravityParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly homeDir: string;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(options: AntigravityParserOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.customQueryRows = options.queryRows;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: getAntigravityConversationDirs(this.homeDir)[0] ?? "",
    };
  }

  isInstalled(): boolean {
    return getAntigravityConversationDirs(this.homeDir).some((directory) =>
      existsSync(directory),
    );
  }

  listCacheInputs(): ParseCacheInputs | null {
    const { sources, incomplete } = discoverDatabases(this.homeDir);
    if (incomplete) return null;
    const sqliteDbs = sources.map((source) => source.dbPath);
    for (const { directory } of CHANNELS) {
      const summariesDb = join(
        this.homeDir,
        ".gemini",
        directory,
        "conversation_summaries.db",
      );
      if (existsSync(summariesDb)) {
        sqliteDbs.push(summariesDb);
      }
    }
    return { sqliteDbs };
  }

  private async queryDatabase(dbPath: string): Promise<{
    generators: GeneratorRow[];
    steps: StepRow[];
    metadataRows: TrajectoryMetadataRow[];
  }> {
    if (this.customQueryRows) {
      const queryRows = this.customQueryRows;
      // Keep hex() on the custom/CLI query path so binary BLOBs stay intact.
      const generators = await queryRows<GeneratorRow>(
        dbPath,
        "SELECT idx, hex(data) AS data FROM gen_metadata ORDER BY idx",
      );
      const steps = await queryRows<StepRow>(
        dbPath,
        "SELECT idx, hex(metadata) AS metadata FROM steps ORDER BY idx",
      );
      let metadataRows: TrajectoryMetadataRow[];
      try {
        metadataRows = await queryRows<TrajectoryMetadataRow>(
          dbPath,
          "SELECT hex(data) AS data FROM trajectory_metadata_blob",
        );
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (message.includes("no such table")) {
          metadataRows = [];
        } else {
          throw error;
        }
      }
      return { generators, steps, metadataRows };
    }

    return withSqliteReadonlySession(dbPath, (session) => {
      // Native node:sqlite returns BLOB columns directly as Uint8Array,
      // avoiding SQLite hex() expansion and JS hex-decoding overhead.
      const generatorsSql = session.nativeBlobs
        ? "SELECT idx, data FROM gen_metadata ORDER BY idx"
        : "SELECT idx, hex(data) AS data FROM gen_metadata ORDER BY idx";
      const stepsSql = session.nativeBlobs
        ? "SELECT idx, metadata FROM steps ORDER BY idx"
        : "SELECT idx, hex(metadata) AS metadata FROM steps ORDER BY idx";
      const metadataSql = session.nativeBlobs
        ? "SELECT data FROM trajectory_metadata_blob"
        : "SELECT hex(data) AS data FROM trajectory_metadata_blob";

      const generators = session.query<GeneratorRow>(generatorsSql);
      const steps = session.query<StepRow>(stepsSql);
      let metadataRows: TrajectoryMetadataRow[];
      try {
        metadataRows = session.query<TrajectoryMetadataRow>(metadataSql);
      } catch (error) {
        const message = (error as Error).message ?? "";
        if (message.includes("no such table")) {
          metadataRows = [];
        } else {
          throw error;
        }
      }
      return { generators, steps, metadataRows };
    });
  }

  // Both channels are live WAL databases. A main-file mtime list would miss
  // committed rows, so this parser deliberately does not expose listSourceFiles.
  async parse(): Promise<ParseResult> {
    return this.runParse();
  }

  async parseWithFileCache(fileCache: FileParseCache): Promise<ParseResult> {
    return this.runParse(fileCache);
  }

  private async runParse(fileCache?: FileParseCache): Promise<ParseResult> {
    const { sources, incomplete: discoveryIncomplete } = discoverDatabases(
      this.homeDir,
    );
    const knownStemsByNamespace = new Map<string, Set<string>>();
    for (const source of sources) {
      let stems = knownStemsByNamespace.get(source.namespace);
      if (!stems) {
        stems = new Set<string>();
        knownStemsByNamespace.set(source.namespace, stems);
      }
      stems.add(source.stem);
    }

    const summariesByNamespace = new Map<
      string,
      Map<string, AntigravityConversationSummary>
    >();
    if (!this.customQueryRows) {
      for (const { directory, namespace } of CHANNELS) {
        const channelDir = join(this.homeDir, ".gemini", directory);
        const summaries = await loadAntigravitySummaries(channelDir);
        if (summaries.size > 0) {
          summariesByNamespace.set(namespace, summaries);
        }
      }
    }

    const linksByNamespace = new Map<
      string,
      Map<string, TrajectoryParentLink>
    >();
    const parsedSources: Array<{
      source: DatabaseSource;
      entries: Map<string, TokenUsageEntry>;
    }> = [];
    const activeCacheKeys =
      fileCache && !this.customQueryRows ? new Set<string>() : null;
    let incomplete = discoveryIncomplete;
    let partial = false;

    for (const source of sources) {
      let cached: CachedAntigravityDbData | undefined;
      let dbFingerprint: string | null = null;
      const cacheKey = `${source.dbPath}\u0000${source.sessionId}`;

      if (fileCache && !this.customQueryRows) {
        activeCacheKeys?.add(cacheKey);
        dbFingerprint = computeWalDbFingerprint(source.dbPath);
        cached = fileCache.get<CachedAntigravityDbData>(
          cacheKey,
          dbFingerprint,
        );
      }

      if (cached) {
        const sourceEntries = new Map<string, TokenUsageEntry>();
        for (const item of cached.entries) {
          sourceEntries.set(item.key, {
            sessionId: item.sessionId,
            source: TOOL_ID,
            model: item.model,
            project: item.project,
            timestamp: new Date(item.timestampMs),
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            reasoningTokens: 0,
            cachedTokens: item.cachedTokens,
            cacheCreationTokens: item.cacheCreationTokens,
            ...(item.durationMs !== undefined
              ? { durationMs: item.durationMs }
              : {}),
            ...(item.ttftMs !== undefined ? { ttftMs: item.ttftMs } : {}),
            ...(item.timingEstimated ? { timingEstimated: true } : {}),
          });
        }
        if (cached.link.parentStem || cached.link.rootStem) {
          let links = linksByNamespace.get(source.namespace);
          if (!links) {
            links = new Map<string, TrajectoryParentLink>();
            linksByNamespace.set(source.namespace, links);
          }
          links.set(source.stem, cached.link);
        }
        parsedSources.push({ source, entries: sourceEntries });
        continue;
      }

      let generators: GeneratorRow[];
      let steps: StepRow[];
      let metadataRows: TrajectoryMetadataRow[];
      try {
        ({ generators, steps, metadataRows } = await this.queryDatabase(
          source.dbPath,
        ));
      } catch (error) {
        incomplete = true;
        process.stderr.write(
          `warn: antigravity sqlite parse failed (${source.dbPath}: ${(error as Error).message})\n`,
        );
        continue;
      }

      const result = this.parseDatabase(
        source.sessionId,
        source.namespace,
        generators,
        steps,
      );
      let sourcePartial = result.partial;
      const link = parseTrajectoryLink(metadataRows, source.stem, () => {
        sourcePartial = true;
      });
      partial ||= sourcePartial;
      if (link.parentStem || link.rootStem) {
        let links = linksByNamespace.get(source.namespace);
        if (!links) {
          links = new Map<string, TrajectoryParentLink>();
          linksByNamespace.set(source.namespace, links);
        }
        links.set(source.stem, link);
      }
      if (fileCache && !this.customQueryRows && !sourcePartial) {
        const serializedEntries: CachedAntigravityEntry[] = [];
        for (const [key, entry] of result.entries) {
          serializedEntries.push({
            key,
            sessionId: entry.sessionId ?? source.sessionId,
            model: entry.model,
            project: entry.project,
            timestampMs: entry.timestamp.getTime(),
            inputTokens: entry.inputTokens,
            outputTokens: entry.outputTokens,
            cachedTokens: entry.cachedTokens,
            cacheCreationTokens: entry.cacheCreationTokens ?? 0,
            ...(entry.durationMs !== undefined
              ? { durationMs: entry.durationMs }
              : {}),
            ...(entry.ttftMs !== undefined ? { ttftMs: entry.ttftMs } : {}),
            ...(entry.timingEstimated ? { timingEstimated: true } : {}),
          });
        }
        fileCache.set<CachedAntigravityDbData>(cacheKey, dbFingerprint, {
          entries: serializedEntries,
          link,
        });
      }
      parsedSources.push({ source, entries: result.entries });
    }

    if (fileCache && activeCacheKeys) {
      fileCache.prune(activeCacheKeys);
    }

    const rootCacheByNamespace = new Map<string, Map<string, string>>();
    const resolveSessionId = (source: DatabaseSource) => {
      const knownStems = knownStemsByNamespace.get(source.namespace);
      const links = linksByNamespace.get(source.namespace);
      if (!knownStems || !links || links.size === 0) {
        return source.sessionId;
      }
      let cache = rootCacheByNamespace.get(source.namespace);
      if (!cache) {
        cache = new Map<string, string>();
        rootCacheByNamespace.set(source.namespace, cache);
      }
      return `${source.namespace}${resolveRootStem(source.stem, knownStems, links, cache)}`;
    };

    const selected = new Map<string, TokenUsageEntry>();
    for (const { source, entries: sourceEntries } of parsedSources) {
      const rootSessionId = resolveSessionId(source);
      const summaries = summariesByNamespace.get(source.namespace);
      const link = linksByNamespace.get(source.namespace)?.get(source.stem);
      const rootStem =
        source.namespace && rootSessionId.startsWith(source.namespace)
          ? rootSessionId.slice(source.namespace.length)
          : rootSessionId;
      const summaryProject = summaries
        ? (resolveSummaryProject(
            source.stem,
            summaries,
            link?.parentStem ?? link?.rootStem,
          ) ?? resolveSummaryProject(rootStem, summaries))
        : null;
      for (const [key, entry] of sourceEntries) {
        // Per-database maps already retain the last step for a response. Across
        // databases the first response wins, with stable preceding Insiders.
        if (!selected.has(key)) {
          const nextProject =
            summaryProject && entry.project === "unknown"
              ? summaryProject
              : entry.project;
          selected.set(
            key,
            rootSessionId === entry.sessionId && nextProject === entry.project
              ? entry
              : { ...entry, sessionId: rootSessionId, project: nextProject },
          );
        }
      }
    }

    const entries = [...selected.values()].filter(
      (entry) => usageTotal(entry) > 0,
    );
    const events: SessionEvent[] = [];
    for (const entry of entries) {
      if (!entry.sessionId) continue;
      events.push({
        sessionId: entry.sessionId,
        source: TOOL_ID,
        project: entry.project,
        timestamp: entry.timestamp,
        role: "assistant",
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(events, entries),
      ...(incomplete ? { incomplete: true } : {}),
      ...(partial ? { partial: true } : {}),
    };
  }

  private parseDatabase(
    sessionId: string,
    namespace: string,
    generators: GeneratorRow[],
    steps: StepRow[],
  ): { entries: Map<string, TokenUsageEntry>; partial: boolean } {
    const entries = new Map<string, TokenUsageEntry>();
    const stepSpans = new Map<
      string,
      { beganMs: number | null; firstMs: number | null; endedMs: number | null }
    >();
    const generatorData = new Map<number, unknown>();
    const decodedModels = new Map<number, string>();
    const decodedGenTimings = new Map<
      number,
      { durationMs?: number; ttftMs?: number; timingEstimated?: boolean }
    >();
    let partial = false;
    const markPartial = () => {
      partial = true;
    };
    const resolveModel = (index: number | undefined): string => {
      if (index === undefined) return "unknown";
      const cached = decodedModels.get(index);
      if (cached !== undefined) return cached;
      const model = readModel(generatorData, index, markPartial);
      decodedModels.set(index, model);
      return model;
    };
    const resolveGeneratorTiming = (index: number | undefined) => {
      if (index === undefined || !generatorData.has(index)) return {};
      const cached = decodedGenTimings.get(index);
      if (cached !== undefined) return cached;
      const timing = extractAntigravityGeneratorTiming(
        toBytes(generatorData.get(index)),
      );
      decodedGenTimings.set(index, timing);
      return timing;
    };

    for (const row of generators) {
      if (!row || typeof row !== "object") {
        markPartial();
        continue;
      }
      const index = toIndex(row.idx);
      if (index === null) {
        markPartial();
        continue;
      }
      generatorData.set(index, row.data);
    }

    const orderedSteps = steps
      .map((row, order) => ({ row, order }))
      .sort((left, right) => {
        const leftIndex = toIndex(left.row?.idx);
        const rightIndex = toIndex(right.row?.idx);
        if (leftIndex === null)
          return rightIndex === null ? left.order - right.order : 1;
        if (rightIndex === null) return -1;
        return leftIndex - rightIndex || left.order - right.order;
      });

    for (const { row } of orderedSteps) {
      if (!row || typeof row !== "object") {
        markPartial();
        continue;
      }
      const stepIndex = toIndex(row.idx);
      if (stepIndex === null) {
        markPartial();
        continue;
      }
      const metadataBytes = toBytes(row.metadata);
      if (!metadataBytes) {
        if (row.metadata !== null && row.metadata !== undefined) markPartial();
        continue;
      }

      let metadata: ProtobufField[];
      let timestamp: Date | null;
      let usageBytes: Uint8Array | undefined;
      let modelIndex: number | undefined;
      try {
        metadata = decodeProtobuf(metadataBytes);
        timestamp = parseTimestamp(metadata);
        usageBytes = getProtobufBytes(metadata, 9);
        modelIndex = generatorIndex(metadata);
      } catch {
        markPartial();
        continue;
      }
      if (!usageBytes) continue;

      let usage: Usage;
      try {
        usage = parseUsage(decodeProtobuf(usageBytes));
      } catch {
        markPartial();
        continue;
      }

      const usageTotal =
        usage.inputTokens +
        usage.outputTokens +
        usage.cachedTokens +
        usage.cacheCreationTokens;
      // A step can be rewritten while it is still incomplete. Zero-usage
      // snapshots carry no billing evidence and must not erase a known response.
      if (usageTotal === 0) continue;
      if (!timestamp) {
        markPartial();
        continue;
      }

      const key = usage.responseId
        ? `response:${namespace}${usage.responseId}`
        : `step:${sessionId}:${stepIndex}`;

      const rawSpan = extractAntigravityStepTimestamps(metadata);
      const prevSpan = stepSpans.get(key);
      const mergedSpan = prevSpan
        ? {
            beganMs: prevSpan.beganMs ?? rawSpan.beganMs,
            firstMs: prevSpan.firstMs ?? rawSpan.firstMs,
            endedMs: rawSpan.endedMs ?? prevSpan.endedMs,
          }
        : rawSpan;
      stepSpans.set(key, mergedSpan);

      const stepTiming = computeAntigravityStepTiming(
        mergedSpan.beganMs,
        mergedSpan.firstMs,
        mergedSpan.endedMs,
      );
      const timing =
        stepTiming.durationMs !== undefined
          ? stepTiming
          : resolveGeneratorTiming(modelIndex);

      const entry: TokenUsageEntry = {
        sessionId,
        source: TOOL_ID,
        model: resolveModel(modelIndex),
        project: "unknown",
        timestamp,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: 0,
        cachedTokens: usage.cachedTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        ...(timing.durationMs !== undefined
          ? { durationMs: timing.durationMs }
          : {}),
        ...(timing.ttftMs !== undefined ? { ttftMs: timing.ttftMs } : {}),
        ...(timing.timingEstimated ? { timingEstimated: true } : {}),
      };
      // Later non-empty steps replace earlier snapshots for the same response.
      entries.set(key, entry);
    }

    return { entries, partial };
  }
}

registerParser(new AntigravityParser());
