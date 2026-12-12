import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { readFileSafe } from "../infrastructure/fs/utils";
import {
  type SqliteQueryRows,
  withSqliteReadonlySession,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  parseOptionalTokenCount,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "mothx";
const TOOL_NAME = "MothX";

const SETTINGS_FILENAME = "settings.json";
const SESSIONS_DIRNAME = "sessions";
const DB_FILENAME = "sessions.db";
const EVENT_STORE_DIRNAME = "event-store";
const MANIFEST_FILENAME = "manifest.json";
const MAX_ENRICHMENT_TIME_DIFF_MS = 60_000;

const TABLES_QUERY = `SELECT name FROM sqlite_master WHERE type = 'table'`;

const SESSIONS_QUERY = `SELECT
  id,
  cwd,
  timestamp,
  seed_length AS seedLength,
  content_store AS contentStore
FROM sessions`;

const RUNS_QUERY = `SELECT
  id,
  session_id AS sessionId,
  work_dir AS workDir,
  model
FROM session_runs`;

const ENTRIES_QUERY = `SELECT
  seq,
  session_id AS sessionId,
  type,
  timestamp,
  data
FROM entries
ORDER BY session_id ASC, seq ASC`;

const REQUEST_STATS_QUERY = `SELECT
  id,
  timestamp,
  session_id AS sessionId,
  protocol,
  model,
  input_tokens AS inputTokens,
  output_tokens AS outputTokens,
  total_tokens AS totalTokens,
  duration_ms AS durationMs
FROM request_stats
ORDER BY id ASC`;

export interface MothxStoreLocation {
  settingsPath: string | null;
  sessionDir: string;
  dbPath: string;
  eventStoreDir: string;
}

interface SqliteTableRow {
  name: unknown;
}

interface MothxSessionRow {
  id: unknown;
  cwd: unknown;
  timestamp: unknown;
  seedLength: unknown;
  contentStore: unknown;
}

interface MothxRunRow {
  id: unknown;
  sessionId: unknown;
  workDir: unknown;
  model: unknown;
}

interface MothxEntryRow {
  seq: unknown;
  sessionId: unknown;
  type: unknown;
  timestamp: unknown;
  data: unknown;
}

interface MothxStatsRow {
  id: unknown;
  timestamp: unknown;
  sessionId: unknown;
  protocol: unknown;
  model: unknown;
  inputTokens: unknown;
  outputTokens: unknown;
  totalTokens: unknown;
  durationMs: unknown;
}

interface TranscriptUsage {
  sessionId: string;
  runId: string | null;
  timestamp: Date;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

interface SessionInfo {
  project: string;
  seedLength: number;
  contentStore: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(stripUtf8Bom(raw));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function isSafeSessionDirName(value: string): boolean {
  return (
    value !== "." &&
    value !== ".." &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

function resolveContainedSegmentPath(
  sessionEventDir: string,
  rel: unknown,
): string | null {
  const cleanRel = readNonEmptyString(rel);
  if (!cleanRel || isAbsolute(cleanRel)) return null;
  const segPath = resolve(sessionEventDir, cleanRel);
  const relFromDir = relative(sessionEventDir, segPath);
  if (
    !relFromDir ||
    relFromDir === ".." ||
    relFromDir.startsWith(`..${sep}`) ||
    isAbsolute(relFromDir)
  ) {
    return null;
  }
  return segPath;
}

/**
 * Expand `~`, `~/...`, and `~\...` against `home`, matching MothX's
 * `platform.ExpandHome` without rewriting `~` mid-path or `~otheruser`.
 */
export function expandMothxHome(
  rawPath: string,
  home: string = homedir(),
): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Match MothX's `platform.ConfigDir()` (`MOTHX_DIR` override, `%APPDATA%\mothx`
 * on Windows, `~/.mothx` on Unix-like platforms), plus `TOKEN_ARENA_MOTHX_DIR`.
 */
export function getMothxConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const explicit =
    readNonEmptyString(env.TOKEN_ARENA_MOTHX_DIR) ??
    readNonEmptyString(env.MOTHX_DIR);
  if (explicit) {
    return expandMothxHome(explicit, home);
  }
  if (platform === "win32") {
    const appData = readNonEmptyString(env.APPDATA);
    return appData
      ? join(appData, "mothx")
      : join(home, "AppData", "Roaming", "mothx");
  }
  return join(home, ".mothx");
}

export function resolveMothxStore(
  resolveConfigDir: () => string = getMothxConfigDir,
  home: string = homedir(),
): { store: MothxStoreLocation; incomplete: boolean } {
  const baseDir = resolve(expandMothxHome(resolveConfigDir(), home));
  if (
    existsSync(join(baseDir, DB_FILENAME)) ||
    existsSync(join(baseDir, EVENT_STORE_DIRNAME))
  ) {
    return {
      store: {
        settingsPath: null,
        sessionDir: baseDir,
        dbPath: join(baseDir, DB_FILENAME),
        eventStoreDir: join(baseDir, EVENT_STORE_DIRNAME),
      },
      incomplete: false,
    };
  }

  let settingsPath: string | null = null;
  let sessionDir = join(baseDir, SESSIONS_DIRNAME);
  let incomplete = false;

  const candidateSettings = join(baseDir, SETTINGS_FILENAME);
  if (existsSync(candidateSettings)) {
    settingsPath = candidateSettings;
    const parsed = parseJsonRecord(readFileSafe(candidateSettings));
    if (!parsed) {
      incomplete = true;
    } else {
      const configured = readNonEmptyString(parsed.sessionDir);
      if (configured) {
        const expanded = expandMothxHome(configured, home);
        sessionDir = isAbsolute(expanded)
          ? expanded
          : resolve(baseDir, expanded);
      }
    }
  }

  return {
    store: {
      settingsPath,
      sessionDir,
      dbPath: join(sessionDir, DB_FILENAME),
      eventStoreDir: join(sessionDir, EVENT_STORE_DIRNAME),
    },
    incomplete,
  };
}

/**
 * Split a MothX `request_stats` row (optionally enriched with transcript usage)
 * into TokenArena's five disjoint token categories.
 *
 * Verified against `oschina/mothx`:
 * - Anthropic (`protocol === "anthropic"`): `input` excludes cache (`total = input + cacheRead + cacheWrite + output`).
 * - OpenAI Chat/Responses & Google: `input` includes `cacheRead`.
 * - Google Gemini (`protocol` starts with `"google"`): `output` (`candidatesTokenCount`) and `reasoning` (`thoughtsTokenCount`) are disjoint (`total = input + output + reasoning`).
 * - OpenAI Responses: `output` includes `reasoning`.
 */
export function splitMothxUsage(params: {
  rawInput: number;
  rawOutput: number;
  reportedTotal: number | null;
  protocol: string;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}): {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
} {
  const { rawInput, rawOutput, reportedTotal } = params;
  const protocol = params.protocol.trim().toLowerCase();
  const cacheRead = params.cacheRead ?? 0;
  const cacheWrite = params.cacheWrite ?? 0;
  const reasoning = params.reasoning ?? 0;

  let inputTokens: number;
  let cachedTokens: number;
  let cacheCreationTokens: number;

  if (protocol === "anthropic") {
    if (cacheRead > 0 || cacheWrite > 0) {
      inputTokens = rawInput;
      cachedTokens = cacheRead;
      cacheCreationTokens = cacheWrite;
    } else {
      inputTokens =
        reportedTotal !== null && reportedTotal > rawInput + rawOutput
          ? reportedTotal - rawOutput
          : rawInput;
      cachedTokens = 0;
      cacheCreationTokens = 0;
    }
  } else {
    cachedTokens = Math.min(cacheRead, rawInput);
    cacheCreationTokens = Math.min(cacheWrite, rawInput - cachedTokens);
    inputTokens = rawInput - cachedTokens - cacheCreationTokens;
  }

  let outputTokens: number;
  let reasoningTokens: number;
  if (protocol.startsWith("google") || protocol === "gemini") {
    outputTokens = rawOutput;
    reasoningTokens =
      reasoning > 0
        ? reasoning
        : reportedTotal !== null && reportedTotal > rawInput + rawOutput
          ? reportedTotal - rawInput - rawOutput
          : 0;
  } else {
    reasoningTokens = Math.min(reasoning, rawOutput);
    outputTokens = rawOutput - reasoningTokens;
  }

  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cachedTokens,
    cacheCreationTokens,
  };
}

function parseUsageObject(
  rawUsage: unknown,
  sessionId: string,
  runId: string | null,
  timestamp: Date,
): TranscriptUsage | null {
  if (!isRecord(rawUsage)) return null;
  const input = safeTokenCount(rawUsage.input);
  const output = safeTokenCount(rawUsage.output);
  const reasoning = safeTokenCount(rawUsage.reasoning);
  const cacheRead = safeTokenCount(rawUsage.cacheRead);
  const cacheWrite = safeTokenCount(rawUsage.cacheWrite);
  if (input + output + reasoning + cacheRead + cacheWrite === 0) return null;

  return {
    sessionId,
    runId,
    timestamp,
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
  };
}

function listEventStoreSessionDirs(eventStoreDir: string): string[] | null {
  if (!existsSync(eventStoreDir)) return [];
  try {
    return readdirSync(eventStoreDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return null;
  }
}

export class MothxParser implements IParser {
  readonly tool: ToolDefinition;

  constructor(
    private readonly resolveConfigDir: () => string = getMothxConfigDir,
    private readonly queryRows?: SqliteQueryRows,
  ) {
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: getMothxConfigDir(),
    };
  }

  isInstalled(): boolean {
    const { store } = resolveMothxStore(this.resolveConfigDir);
    return existsSync(store.dbPath);
  }

  listCacheInputs(): ParseCacheInputs | null {
    const { store, incomplete } = resolveMothxStore(this.resolveConfigDir);
    if (incomplete) return null;

    const files: string[] = [];
    const sqliteDbs: string[] = [];

    if (store.settingsPath) {
      files.push(store.settingsPath);
    }
    if (existsSync(store.dbPath)) {
      sqliteDbs.push(store.dbPath);
    }

    const sessionDirs = listEventStoreSessionDirs(store.eventStoreDir);
    if (sessionDirs === null) return null;

    for (const sessionId of sessionDirs) {
      const sessionEventDir = join(store.eventStoreDir, sessionId);
      const manifestPath = join(sessionEventDir, MANIFEST_FILENAME);
      if (!existsSync(manifestPath)) continue;
      files.push(manifestPath);

      const parsed = parseJsonRecord(readFileSafe(manifestPath));
      if (!parsed || !Array.isArray(parsed.active)) return null;

      for (const rel of parsed.active) {
        const segPath = resolveContainedSegmentPath(sessionEventDir, rel);
        if (!segPath) return null;
        if (existsSync(segPath)) {
          files.push(segPath);
        }
      }
    }

    return {
      ...(files.length > 0 ? { files: Array.from(new Set(files)) } : {}),
      ...(sqliteDbs.length > 0 ? { sqliteDbs } : {}),
    };
  }

  async parse(): Promise<ParseResult> {
    const { store, incomplete: storeIncomplete } = resolveMothxStore(
      this.resolveConfigDir,
    );
    if (storeIncomplete) {
      return { buckets: [], sessions: [], incomplete: true };
    }
    if (!existsSync(store.dbPath)) {
      return { buckets: [], sessions: [] };
    }

    let dbData: Awaited<ReturnType<MothxParser["readStoreDb"]>>;
    try {
      dbData = await this.readStoreDb(store.dbPath);
    } catch {
      return { buckets: [], sessions: [], incomplete: true };
    }

    if (!dbData.hasRequestStatsTable) {
      return { buckets: [], sessions: [], incomplete: true };
    }

    const workDirBySession = new Map<string, string>();
    const modelByRunId = new Map<string, string>();
    for (const run of dbData.runs) {
      const runId = readNonEmptyString(run.id);
      const sessionId = readNonEmptyString(run.sessionId);
      const workDir = readNonEmptyString(run.workDir);
      const model = readNonEmptyString(run.model);
      if (sessionId && workDir && !workDirBySession.has(sessionId)) {
        workDirBySession.set(sessionId, workDir);
      }
      if (runId && model) {
        modelByRunId.set(runId, model);
      }
    }

    const sessionInfoMap = new Map<string, SessionInfo>();
    for (const row of dbData.sessions) {
      const sessionId = readNonEmptyString(row.id);
      if (!sessionId) continue;
      const cwd =
        readNonEmptyString(row.cwd) ?? workDirBySession.get(sessionId);
      sessionInfoMap.set(sessionId, {
        project: extractProjectLeaf(cwd),
        seedLength: safeTokenCount(row.seedLength),
        contentStore: readNonEmptyString(row.contentStore) ?? "sqlite",
      });
    }

    const sqliteEntriesBySession = new Map<string, MothxEntryRow[]>();
    for (const entryRow of dbData.entries) {
      const sessionId = readNonEmptyString(entryRow.sessionId);
      if (!sessionId) continue;
      let list = sqliteEntriesBySession.get(sessionId);
      if (!list) {
        list = [];
        sqliteEntriesBySession.set(sessionId, list);
      }
      list.push(entryRow);

      const existing = sessionInfoMap.get(sessionId);
      if (
        (!existing || existing.project === "unknown") &&
        readNonEmptyString(entryRow.type) === "session" &&
        typeof entryRow.data === "string"
      ) {
        const header = parseJsonRecord(entryRow.data);
        if (header) {
          const project = extractProjectLeaf(readNonEmptyString(header.cwd));
          if (existing) {
            if (project !== "unknown") existing.project = project;
          } else {
            sessionInfoMap.set(sessionId, {
              project,
              seedLength: safeTokenCount(header.seedLength),
              contentStore: "sqlite",
            });
          }
        }
      }
    }

    const listedEventDirs = listEventStoreSessionDirs(store.eventStoreDir);
    if (listedEventDirs === null) {
      return { buckets: [], sessions: [], incomplete: true };
    }
    const eventStoreSessions = new Set(listedEventDirs);
    const allTranscriptSessionIds = new Set<string>([
      ...sessionInfoMap.keys(),
      ...sqliteEntriesBySession.keys(),
      ...eventStoreSessions,
    ]);

    const sessionEvents: SessionEvent[] = [];
    const usagesBySession = new Map<string, TranscriptUsage[]>();

    for (const sessionId of allTranscriptSessionIds) {
      const info = sessionInfoMap.get(sessionId) ?? {
        project: extractProjectLeaf(workDirBySession.get(sessionId)),
        seedLength: 0,
        contentStore: eventStoreSessions.has(sessionId)
          ? "event_store"
          : "sqlite",
      };

      const sqliteRows = sqliteEntriesBySession.get(sessionId);
      const useEventStore =
        isSafeSessionDirName(sessionId) &&
        (info.contentStore === "event_store" ||
          (eventStoreSessions.has(sessionId) && !sqliteRows));

      let transcript: {
        events: SessionEvent[];
        usages: TranscriptUsage[];
        incomplete: boolean;
      };
      if (useEventStore) {
        transcript = this.readEventStoreSession(
          join(store.eventStoreDir, sessionId),
          sessionId,
          info.project,
          info.seedLength,
        );
      } else if (sqliteRows) {
        transcript = this.readSqliteSessionEntries(
          sqliteRows,
          sessionId,
          info.project,
          info.seedLength,
        );
      } else {
        continue;
      }

      if (transcript.incomplete) {
        return { buckets: [], sessions: [], incomplete: true };
      }
      for (const event of transcript.events) sessionEvents.push(event);
      if (transcript.usages.length > 0) {
        usagesBySession.set(sessionId, transcript.usages);
      }
    }

    interface ParsedStatsItem {
      index: number;
      sessionId: string | null;
      timestamp: Date;
      protocol: string;
      model: string;
      rawInput: number;
      rawOutput: number;
      reportedTotal: number | null;
      durationMs: number | null;
    }

    const parsedStats: ParsedStatsItem[] = [];
    const statsIndicesBySession = new Map<string, number[]>();

    for (const row of dbData.stats) {
      const timestamp = safeTimestamp(row.timestamp);
      if (!timestamp) continue;

      const rawInput = safeTokenCount(row.inputTokens);
      const rawOutput = safeTokenCount(row.outputTokens);
      const reportedTotal = parseOptionalTokenCount(row.totalTokens);
      const durationRaw = parseOptionalTokenCount(row.durationMs);
      const sessionId = readNonEmptyString(row.sessionId);

      const idx = parsedStats.length;
      parsedStats.push({
        index: idx,
        sessionId,
        timestamp,
        protocol: readNonEmptyString(row.protocol) ?? "",
        model: readNonEmptyString(row.model) ?? "unknown",
        rawInput,
        rawOutput,
        reportedTotal,
        durationMs: durationRaw && durationRaw > 0 ? durationRaw : null,
      });

      if (sessionId) {
        let group = statsIndicesBySession.get(sessionId);
        if (!group) {
          group = [];
          statsIndicesBySession.set(sessionId, group);
        }
        group.push(idx);
      }
    }

    const matchedUsageByStatsIndex = new Map<number, TranscriptUsage>();
    for (const [sessionId, statIndices] of statsIndicesBySession) {
      const candidates = usagesBySession.get(sessionId);
      if (!candidates) continue;

      const pairs: Array<{
        statIdx: number;
        candIdx: number;
        diffMs: number;
      }> = [];
      for (const statIdx of statIndices) {
        const stat = parsedStats[statIdx];
        for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
          const cand = candidates[candIdx];
          if (cand.input !== stat.rawInput || cand.output !== stat.rawOutput) {
            continue;
          }
          const runModel = cand.runId
            ? modelByRunId.get(cand.runId)
            : undefined;
          if (runModel && runModel !== stat.model) {
            continue;
          }
          const diffMs = Math.abs(
            cand.timestamp.getTime() - stat.timestamp.getTime(),
          );
          if (diffMs <= MAX_ENRICHMENT_TIME_DIFF_MS) {
            pairs.push({ statIdx, candIdx, diffMs });
          }
        }
      }

      pairs.sort(
        (a, b) =>
          a.diffMs - b.diffMs || a.statIdx - b.statIdx || a.candIdx - b.candIdx,
      );
      const usedStats = new Set<number>();
      const usedCands = new Set<number>();
      for (const pair of pairs) {
        if (usedStats.has(pair.statIdx) || usedCands.has(pair.candIdx)) {
          continue;
        }
        usedStats.add(pair.statIdx);
        usedCands.add(pair.candIdx);
        matchedUsageByStatsIndex.set(pair.statIdx, candidates[pair.candIdx]);
      }
    }

    const entries: TokenUsageEntry[] = [];
    for (const stat of parsedStats) {
      const enriched = matchedUsageByStatsIndex.get(stat.index);
      const split = splitMothxUsage({
        rawInput: stat.rawInput,
        rawOutput: stat.rawOutput,
        reportedTotal: stat.reportedTotal,
        protocol: stat.protocol,
        cacheRead: enriched?.cacheRead,
        cacheWrite: enriched?.cacheWrite,
        reasoning: enriched?.reasoning,
      });

      if (
        split.inputTokens === 0 &&
        split.outputTokens === 0 &&
        split.reasoningTokens === 0 &&
        split.cachedTokens === 0 &&
        split.cacheCreationTokens === 0
      ) {
        continue;
      }

      const project = stat.sessionId
        ? (sessionInfoMap.get(stat.sessionId)?.project ??
          extractProjectLeaf(workDirBySession.get(stat.sessionId)))
        : "unknown";

      entries.push({
        ...(stat.sessionId ? { sessionId: stat.sessionId } : {}),
        source: TOOL_ID,
        model: stat.model,
        project,
        timestamp: stat.timestamp,
        inputTokens: split.inputTokens,
        outputTokens: split.outputTokens,
        reasoningTokens: split.reasoningTokens,
        cachedTokens: split.cachedTokens,
        cacheCreationTokens: split.cacheCreationTokens,
        ...(stat.durationMs !== null ? { durationMs: stat.durationMs } : {}),
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
  }

  private async readStoreDb(dbPath: string): Promise<{
    hasRequestStatsTable: boolean;
    sessions: MothxSessionRow[];
    runs: MothxRunRow[];
    entries: MothxEntryRow[];
    stats: MothxStatsRow[];
  }> {
    const queryStore = async (
      query: <TRow>(sql: string) => TRow[] | Promise<TRow[]>,
    ) => {
      const tables = new Set(
        (await query<SqliteTableRow>(TABLES_QUERY))
          .map((row) => readNonEmptyString(row.name))
          .filter((name): name is string => name !== null),
      );
      return {
        hasRequestStatsTable: tables.has("request_stats"),
        sessions: tables.has("sessions")
          ? await query<MothxSessionRow>(SESSIONS_QUERY)
          : [],
        runs: tables.has("session_runs")
          ? await query<MothxRunRow>(RUNS_QUERY)
          : [],
        entries: tables.has("entries")
          ? await query<MothxEntryRow>(ENTRIES_QUERY)
          : [],
        stats: tables.has("request_stats")
          ? await query<MothxStatsRow>(REQUEST_STATS_QUERY)
          : [],
      };
    };

    const customQuery = this.queryRows;
    if (customQuery) {
      return queryStore((sql) => customQuery(dbPath, sql));
    }
    return withSqliteReadonlySession(dbPath, (session) =>
      queryStore((sql) => session.query(sql)),
    );
  }

  private readEventStoreSession(
    sessionEventDir: string,
    sessionId: string,
    project: string,
    seedLength: number,
  ): {
    events: SessionEvent[];
    usages: TranscriptUsage[];
    incomplete: boolean;
  } {
    const manifestPath = join(sessionEventDir, MANIFEST_FILENAME);
    if (!existsSync(manifestPath)) {
      return { events: [], usages: [], incomplete: false };
    }

    const manifest = parseJsonRecord(readFileSafe(manifestPath));
    if (!manifest || !Array.isArray(manifest.active)) {
      return { events: [], usages: [], incomplete: true };
    }

    const recordsBySeq = new Map<number, Record<string, unknown>>();
    for (const rel of manifest.active) {
      const segPath = resolveContainedSegmentPath(sessionEventDir, rel);
      if (!segPath) {
        return { events: [], usages: [], incomplete: true };
      }
      const segContent = readFileSafe(segPath);
      if (segContent === null) {
        return { events: [], usages: [], incomplete: true };
      }

      const nonEmptyLines = stripUtf8Bom(segContent)
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0);

      // Only accept events committed by a matching `batch_begin` -> `batch_footer` frame;
      // an unclosed trailing batch or torn final JSON line at segment EOF is an uncommitted crash tail.
      let openBatchId: string | null = null;
      let pendingBatch: Array<[number, Record<string, unknown>]> = [];
      for (let i = 0; i < nonEmptyLines.length; i++) {
        const row = parseJsonRecord(nonEmptyLines[i]);
        if (!row) {
          if (i === nonEmptyLines.length - 1) break;
          return { events: [], usages: [], incomplete: true };
        }
        if (row.kind === "batch_begin") {
          openBatchId = readNonEmptyString(row.batchId);
          pendingBatch = [];
        } else if (row.kind === "event") {
          const seq = parseOptionalTokenCount(row.seq);
          if (
            openBatchId &&
            readNonEmptyString(row.batchId) === openBatchId &&
            seq !== null &&
            seq > 0
          ) {
            pendingBatch.push([seq, row]);
          }
        } else if (row.kind === "batch_footer") {
          if (openBatchId && readNonEmptyString(row.batchId) === openBatchId) {
            for (const [seq, ev] of pendingBatch) {
              recordsBySeq.set(seq, ev);
            }
          }
          openBatchId = null;
          pendingBatch = [];
        }
      }
    }

    const orderedRecords = [...recordsBySeq.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([seq]) => seq > seedLength)
      .map(([, record]) => record);

    const events: SessionEvent[] = [];
    const usages: TranscriptUsage[] = [];

    for (const record of orderedRecords) {
      if (record.eventKind !== "message" || !isRecord(record.payload)) continue;
      const payload = record.payload;
      if (!isRecord(payload.message)) continue;
      const message = payload.message;
      const role =
        message.role === "user" || message.role === "assistant"
          ? message.role
          : null;
      if (!role) continue;

      const timestamp =
        safeTimestamp(message.timestamp) ??
        safeTimestamp(payload.timestamp) ??
        safeTimestamp(record.createdAt);
      if (!timestamp) continue;

      events.push({
        sessionId,
        source: TOOL_ID,
        project,
        timestamp,
        role,
      });

      if (role === "assistant") {
        const runId =
          readNonEmptyString(record.runId) ?? readNonEmptyString(payload.runId);
        const usage = parseUsageObject(
          message.usage,
          sessionId,
          runId,
          timestamp,
        );
        if (usage) usages.push(usage);
      }
    }

    return { events, usages, incomplete: false };
  }

  private readSqliteSessionEntries(
    rows: MothxEntryRow[],
    sessionId: string,
    project: string,
    seedLength: number,
  ): {
    events: SessionEvent[];
    usages: TranscriptUsage[];
    incomplete: boolean;
  } {
    const events: SessionEvent[] = [];
    const usages: TranscriptUsage[] = [];

    for (let index = seedLength; index < rows.length; index++) {
      const row = rows[index];
      if (readNonEmptyString(row.type) !== "message") continue;
      const rawData = typeof row.data === "string" ? row.data : null;
      if (!rawData) continue;

      const parsed = parseJsonRecord(rawData);
      if (!parsed) {
        return { events: [], usages: [], incomplete: true };
      }

      const message = isRecord(parsed.message) ? parsed.message : parsed;
      const role =
        message.role === "user" || message.role === "assistant"
          ? message.role
          : null;
      if (!role) continue;

      const timestamp =
        safeTimestamp(message.timestamp) ??
        safeTimestamp(parsed.timestamp) ??
        safeTimestamp(row.timestamp);
      if (!timestamp) continue;

      events.push({
        sessionId,
        source: TOOL_ID,
        project,
        timestamp,
        role,
      });

      if (role === "assistant") {
        const runId = readNonEmptyString(parsed.runId);
        const usage = parseUsageObject(
          message.usage ?? parsed.usage,
          sessionId,
          runId,
          timestamp,
        );
        if (usage) usages.push(usage);
      }
    }

    return { events, usages, incomplete: false };
  }
}

registerParser(new MothxParser());
