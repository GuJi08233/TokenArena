import { createHash } from "node:crypto";
import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

function getMcodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return (
    [env.MINIMAX_DATA_DIR, env.MAVIS_DATA_DIR]
      .map((value) => value?.trim())
      .find(Boolean) || join(homedir(), ".minimax")
  );
}

export function getMcodeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(getMcodeDataDir(env), "v2", "sqlite", "runtime-state.sqlite");
}

interface UsageRow {
  id: string | number;
  sessionId: string | null | undefined;
  model: string | null;
  timestamp: unknown;
  inputTokens: unknown;
  outputTokens: unknown;
  reasoningTokens: unknown;
  cachedTokens: unknown;
  cacheCreationTokens: unknown;
}

interface SessionRow {
  sessionId: string | null | undefined;
  directory: string | null;
}

interface JsonlLedger {
  entries: TokenUsageEntry[];
  events: SessionEvent[];
  hasData: boolean;
  incomplete: boolean;
}

interface MessageFiles {
  files: string[];
  incomplete: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingUsageTable(error: unknown): boolean {
  return /\bno such table: local_runtime_token_usage\b/i.test(
    errorMessage(error),
  );
}

function normalizeModel(value: unknown): string {
  const nativeModel = typeof value === "string" && value ? value : "unknown";
  // 第一段为供应商命名空间，后续的 vendor/model 层级必须保留。
  const model = nativeModel.includes("/")
    ? nativeModel.slice(nativeModel.indexOf("/") + 1)
    : nativeModel;
  return model || "unknown";
}

function projectName(directory: string | null): string {
  return extractProjectLeaf(directory);
}

function timestampFromValue(value: unknown): Date | null {
  return safeTimestamp(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readId(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = String(value).trim();
  return id || null;
}

function decodeBase64(
  value: string,
  encoding: "base64" | "base64url",
): string | null {
  const normalized =
    encoding === "base64url"
      ? value.replace(/\+/g, "-").replace(/\//g, "_")
      : value.replace(/-/g, "+").replace(/_/g, "/");
  const pattern =
    encoding === "base64url"
      ? /^[A-Za-z0-9_-]+={0,2}$/
      : /^[A-Za-z0-9+/]+={0,2}$/;
  if (!normalized || !pattern.test(normalized)) return null;

  const unpadded = trimTrailingSeparators(normalized, "=");
  if (unpadded.length % 4 === 1) return null;
  const input =
    encoding === "base64url"
      ? unpadded
      : unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);
  const bytes = Buffer.from(input, encoding);
  if (bytes.length === 0) return null;

  const decoded = bytes.toString("utf8");
  if (!Buffer.from(decoded, "utf8").equals(bytes)) return null;
  if (trimTrailingSeparators(bytes.toString(encoding), "=") !== unpadded) {
    return null;
  }
  return decoded;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function decodeSessionId(encoded: string): string {
  const inputs = new Set<string>();
  try {
    inputs.add(decodeURIComponent(encoded));
  } catch {
    // A literal percent sign is not URL encoding; the base64 attempts below
    // still get a chance to decode the original value.
  }
  inputs.add(encoded);

  // URL-decoded/original values crossed with standard/URL-safe base64 cover
  // padded and unpadded historical directory names.
  for (const input of inputs) {
    for (const encoding of ["base64", "base64url"] as const) {
      const decoded = decodeBase64(input, encoding);
      if (decoded && !hasControlCharacters(decoded)) return decoded;
    }
  }
  return encoded;
}

function sessionIdFromPath(filePath: string): string {
  const marker = filePath.lastIndexOf("-session_");
  if (marker < 0) return basename(dirname(filePath)) || "unknown";
  const encoded =
    filePath.slice(marker + "-session_".length).split(/[\\/]/, 1)[0] ?? "";
  return decodeSessionId(encoded) || "unknown";
}

function findMessageFiles(sessionsDir: string): MessageFiles {
  const files: string[] = [];
  let incomplete = false;

  const visit = (directory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      incomplete = true;
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (
        (entry.isFile() || entry.isSymbolicLink()) &&
        /^messages.*\.jsonl$/.test(entry.name)
      ) {
        files.push(path);
      }
    }
  };

  if (existsSync(sessionsDir)) visit(sessionsDir);
  return { files, incomplete };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = asRecord(value);
  if (record) {
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function semanticFingerprint(
  sessionId: string,
  record: Record<string, unknown>,
) {
  return createHash("sha256")
    .update(stableJson([sessionId, record]))
    .digest("hex");
}

interface JsonlUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

function readJsonlUsage(value: Record<string, unknown>): JsonlUsage {
  const cache = asRecord(value.cache);
  const input = safeTokenCount(
    value.input ?? value.input_tokens ?? value.inputTokens,
  );
  const output = safeTokenCount(
    value.output ?? value.output_tokens ?? value.outputTokens,
  );
  const reasoningTokens = safeTokenCount(
    value.reasoning ?? value.reasoning_tokens ?? value.reasoningTokens,
  );
  const cachedTokens = safeTokenCount(
    value.cacheRead ??
      cache?.read ??
      value.cache_read ??
      value.cache_read_tokens ??
      value.cachedTokens,
  );
  const cacheCreationTokens = safeTokenCount(
    value.cacheWrite ??
      cache?.write ??
      value.cache_write ??
      value.cache_write_tokens ??
      value.cacheCreationTokens,
  );
  const hasComponentTokens =
    input > 0 ||
    output > 0 ||
    reasoningTokens > 0 ||
    cachedTokens > 0 ||
    cacheCreationTokens > 0;
  return {
    // Match MiniMax's native SQLite projection for older total-only records.
    inputTokens: hasComponentTokens
      ? input
      : safeTokenCount(value.total_tokens ?? value.totalTokens),
    outputTokens: hasComponentTokens ? output : 0,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
  };
}

function emptyJsonlLedger(): JsonlLedger {
  return { entries: [], events: [], hasData: false, incomplete: false };
}

function parseJsonlLedger(sessionsDir: string | null): JsonlLedger {
  if (!sessionsDir) return emptyJsonlLedger();

  const { files, incomplete } = findMessageFiles(sessionsDir);
  const ledger = emptyJsonlLedger();
  ledger.incomplete = incomplete;
  const deduplicated = new Map<
    string,
    { entry: TokenUsageEntry; event: SessionEvent }
  >();

  for (const filePath of files) {
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      ledger.incomplete = true;
      process.stderr.write(
        `warn: mcode JSONL read failed (${errorMessage(error)})\n`,
      );
      continue;
    }

    const lines = stripUtf8Bom(content).split(/\r?\n/);
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        ledger.incomplete = true;
        process.stderr.write(
          `warn: mcode JSONL parse failed (${filePath}:${index + 1})\n`,
        );
        continue;
      }

      const envelope = asRecord(parsed);
      const message = envelope ? asRecord(envelope.message ?? envelope) : null;
      if (!envelope || !message || typeof message.role !== "string") {
        ledger.incomplete = true;
        process.stderr.write(
          `warn: mcode JSONL record is invalid (${filePath}:${index + 1})\n`,
        );
        continue;
      }
      if (message.role !== "assistant") continue;
      const usage = asRecord(message.usage);
      if (!usage) continue;

      const timestamp = timestampFromValue(message.timestamp);
      if (!timestamp) continue;
      const counters = readJsonlUsage(usage);
      if (
        counters.inputTokens +
          counters.outputTokens +
          counters.reasoningTokens +
          counters.cachedTokens +
          counters.cacheCreationTokens ===
        0
      ) {
        continue;
      }

      const sessionId = sessionIdFromPath(filePath);
      const messageId = readId(
        envelope.message_id ?? envelope.messageId ?? message.message_id,
      );
      const key = messageId
        ? JSON.stringify([sessionId, messageId])
        : `fingerprint:${semanticFingerprint(sessionId, envelope)}`;
      if (deduplicated.has(key)) continue;
      deduplicated.set(key, {
        entry: {
          sessionId,
          source: "mcode",
          project: "unknown",
          model: normalizeModel(message.model),
          timestamp,
          ...counters,
        },
        event: {
          sessionId,
          source: "mcode",
          project: "unknown",
          timestamp,
          role: "assistant",
        },
      });
      ledger.hasData = true;
    }
  }

  for (const { entry, event } of deduplicated.values()) {
    ledger.entries.push(entry);
    ledger.events.push(event);
  }
  return ledger;
}

function resultFromLedger(
  entries: TokenUsageEntry[],
  events: SessionEvent[],
  incomplete = false,
): ParseResult {
  return {
    buckets: aggregateToBuckets(entries),
    sessions: extractSessions(events, entries),
    ...(incomplete ? { incomplete: true } : {}),
  };
}

export class McodeParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dbPath: string;
  private readonly sessionsDir: string | null;
  private readonly customQueryRows?: SqliteQueryRows;

  constructor(
    options: {
      dbPath?: string;
      dataDir?: string;
      sessionsDir?: string;
      queryRows?: SqliteQueryRows;
    } = {},
  ) {
    const dataDir =
      options.dataDir ?? (options.dbPath ? undefined : getMcodeDataDir());
    this.dbPath =
      options.dbPath ??
      join(
        dataDir ?? getMcodeDataDir(),
        "v2",
        "sqlite",
        "runtime-state.sqlite",
      );
    this.sessionsDir =
      options.sessionsDir ?? (dataDir ? join(dataDir, "v2", "sessions") : null);
    this.customQueryRows = options.queryRows;
    this.tool = { id: "mcode", name: "MiniMax Code", dataDir: this.dbPath };
  }

  async parse(): Promise<ParseResult> {
    if (!existsSync(this.dbPath)) return this.parseJsonlFallback();

    const usageQuery = `SELECT
        id, session_id AS sessionId, model, ts AS timestamp,
        input_tokens AS inputTokens, output_tokens AS outputTokens,
        reasoning_tokens AS reasoningTokens, cache_read_tokens AS cachedTokens,
        cache_write_tokens AS cacheCreationTokens
        FROM local_runtime_token_usage ORDER BY id`;
    const sessionsQuery =
      "SELECT session_id AS sessionId, workspace_dir AS directory FROM local_runtime_sessions";

    let rows: UsageRow[];
    let sessions: SessionRow[] = [];
    let incomplete = false;
    try {
      const readDb = async (
        runQuery: <TRow>(sql: string) => Promise<TRow[]> | TRow[],
      ) => {
        // 只读取原生已提交的用量表，避免把运行时事件重放为第二份账单。
        const usageRows = await runQuery<UsageRow>(usageQuery);
        let sessionRows: SessionRow[] = [];
        let sessionIncomplete = false;
        try {
          sessionRows = await runQuery<SessionRow>(sessionsQuery);
        } catch (error) {
          // 旧版可缺少元数据表；锁定等读取失败仍标记不完整，阻止破坏性重建。
          if (
            !errorMessage(error).includes(
              "no such table: local_runtime_sessions",
            )
          ) {
            sessionIncomplete = true;
            process.stderr.write(
              `warn: mcode session metadata parse failed (${errorMessage(error)})\n`,
            );
          }
        }
        return { usageRows, sessionRows, sessionIncomplete };
      };

      const customQueryRows = this.customQueryRows;
      const loaded = customQueryRows
        ? await readDb((sql) => customQueryRows(this.dbPath, sql))
        : await withSqliteReadonlySession(this.dbPath, (session) =>
            readDb((sql) => session.query(sql)),
          );
      rows = loaded.usageRows;
      sessions = loaded.sessionRows;
      incomplete = loaded.sessionIncomplete;
    } catch (error) {
      if (isMissingUsageTable(error)) return this.parseJsonlFallback(true);
      process.stderr.write(
        `warn: mcode usage parse failed (${errorMessage(error)})\n`,
      );
      return { buckets: [], sessions: [], incomplete: true };
    }

    const projects = new Map<string, string>();
    for (const row of sessions) {
      const sessionId =
        typeof row.sessionId === "string" ? row.sessionId.trim() : "";
      if (!sessionId) continue;
      const project = projectName(row.directory);
      if (project !== "unknown") projects.set(sessionId, project);
    }

    const entries: TokenUsageEntry[] = [];
    const events: SessionEvent[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const timestamp = timestampFromValue(row.timestamp);
      if (!timestamp) continue;
      const sessionId =
        typeof row.sessionId === "string" && row.sessionId.trim().length > 0
          ? row.sessionId.trim()
          : null;
      const key = JSON.stringify([sessionId, row.id]);
      if (seen.has(key)) continue;
      seen.add(key);
      const project = (sessionId && projects.get(sessionId)) || "unknown";
      const entry: TokenUsageEntry = {
        ...(sessionId ? { sessionId } : {}),
        source: "mcode",
        project,
        model: normalizeModel(row.model),
        timestamp,
        inputTokens: safeTokenCount(row.inputTokens),
        outputTokens: safeTokenCount(row.outputTokens),
        reasoningTokens: safeTokenCount(row.reasoningTokens),
        cachedTokens: safeTokenCount(row.cachedTokens),
        cacheCreationTokens: safeTokenCount(row.cacheCreationTokens),
      };
      if (
        entry.inputTokens +
          entry.outputTokens +
          entry.reasoningTokens +
          entry.cachedTokens +
          (entry.cacheCreationTokens ?? 0) ===
        0
      )
        continue;
      entries.push(entry);
      if (sessionId) {
        events.push({
          sessionId,
          source: "mcode",
          project: entry.project,
          timestamp,
          role: "assistant",
        });
      }
    }

    // SQLite is authoritative whenever it is readable. JSONL is consulted only
    // to prove that an empty SQLite ledger is not hiding older history.
    if (!incomplete && entries.length === 0) {
      const jsonl = parseJsonlLedger(this.sessionsDir);
      if (jsonl.incomplete || jsonl.hasData) {
        return { buckets: [], sessions: [], incomplete: true };
      }
    }

    return resultFromLedger(entries, events, incomplete);
  }

  isInstalled(): boolean {
    return (
      existsSync(this.dbPath) ||
      (this.sessionsDir !== null && existsSync(this.sessionsDir))
    );
  }

  listCacheInputs(): ParseCacheInputs | null {
    const sqliteDbs = existsSync(this.dbPath) ? [this.dbPath] : [];
    const jsonl = this.sessionsDir
      ? findMessageFiles(this.sessionsDir)
      : { files: [], incomplete: false };
    if (jsonl.incomplete) return null;
    return { sqliteDbs, files: jsonl.files };
  }

  private parseJsonlFallback(required = false): ParseResult {
    const jsonl = parseJsonlLedger(this.sessionsDir);
    const incomplete = jsonl.incomplete || (required && !jsonl.hasData);
    return resultFromLedger(jsonl.entries, jsonl.events, incomplete);
  }
}

registerParser(new McodeParser());
