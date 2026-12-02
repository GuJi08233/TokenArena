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
  readSqliteRowsReadonly,
  type SqliteQueryRows,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import {
  decodeProtobuf,
  getProtobufBytes,
  getProtobufMessage,
  getProtobufString,
  getProtobufVarint,
  ProtobufDecodeError,
  type ProtobufField,
} from "./shared/protobuf";
import type { IParser, ToolDefinition } from "./types";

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

interface DatabaseSource {
  dbPath: string;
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
    return Uint8Array.from(Buffer.from(trimmed, "hex"));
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
        sessionId: `${namespace}${stem}`,
        namespace,
      });
    }
  }

  return { sources, incomplete };
}

export class AntigravityParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly homeDir: string;
  private readonly queryRows: SqliteQueryRows;

  constructor(options: AntigravityParserOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.queryRows = options.queryRows ?? readSqliteRowsReadonly;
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

  // Both channels are live WAL databases. A main-file mtime list would miss
  // committed rows, so this parser deliberately does not expose listSourceFiles.
  async parse(): Promise<ParseResult> {
    const { sources, incomplete: discoveryIncomplete } = discoverDatabases(
      this.homeDir,
    );
    const selected = new Map<string, TokenUsageEntry>();
    let incomplete = discoveryIncomplete;
    let partial = false;

    for (const source of sources) {
      let generators: GeneratorRow[];
      let steps: StepRow[];
      try {
        // Encode BLOB columns with hex() so the sqlite3 -json CLI fallback
        // never corrupts binary protobuf bytes when node:sqlite is unavailable.
        generators = await this.queryRows<GeneratorRow>(
          source.dbPath,
          "SELECT idx, hex(data) AS data FROM gen_metadata ORDER BY idx",
        );
        steps = await this.queryRows<StepRow>(
          source.dbPath,
          "SELECT idx, hex(metadata) AS metadata FROM steps ORDER BY idx",
        );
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
      partial ||= result.partial;
      for (const [key, entry] of result.entries) {
        // Per-database maps already retain the last step for a response. Across
        // databases the first response wins, with stable preceding Insiders.
        if (!selected.has(key)) selected.set(key, entry);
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
    const generatorData = new Map<number, unknown>();
    let partial = false;
    const markPartial = () => {
      partial = true;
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

      const entry: TokenUsageEntry = {
        sessionId,
        source: TOOL_ID,
        model: readModel(generatorData, modelIndex, markPartial),
        project: "unknown",
        timestamp,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        reasoningTokens: 0,
        cachedTokens: usage.cachedTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
      };
      const key = usage.responseId
        ? `response:${namespace}${usage.responseId}`
        : `step:${sessionId}:${stepIndex}`;
      // Later non-empty steps replace earlier snapshots for the same response.
      entries.set(key, entry);
    }

    return { entries, partial };
  }
}

registerParser(new AntigravityParser());
