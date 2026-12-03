import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import {
  readSqliteRowsReadonly,
  type SqliteQueryRows,
} from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "openmausbot";
const TOOL_NAME = "OpenMausBot";
const API_DRIVERS = new Set([
  "cerebras",
  "greenference",
  "modelgo",
  "grok",
  "groq",
  "meta",
  "minimax",
  "mistral",
  "openai-compat",
]);

const REQUIRED_THREAD_ID = "__tokenarena_required_thread_id";
const REQUIRED_AT = "__tokenarena_required_at";
const REQUIRED_ROLE = "__tokenarena_required_role";
const REQUIRED_KIND = "__tokenarena_required_kind";

type Row = Record<string, unknown>;

interface BotTask {
  threadId: string;
  project: string;
}

interface UsageRecord {
  threadId: string;
  driverKind: string;
  model: string;
  input: number;
  output: number;
  cached: number;
  written: number;
  timestamp: Date | null;
}

export interface OpenMausBotParserOptions {
  dataDir?: string;
  queryRows?: SqliteQueryRows;
}

function expandHome(value: string, home = homedir()): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}

export function getOpenMausBotDataDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.OMB_DATA_DIR?.trim();
  return configured ? expandHome(configured) : join(homedir(), ".openmausbot");
}

function isRecord(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" && typeof value !== "string") return 0;
  if (typeof value === "string" && !value.trim()) return 0;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

function toTimestamp(value: unknown): Date | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  let date: Date;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric)) return null;
      date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
    } else {
      date = new Date(trimmed);
    }
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

function projectName(value: unknown): string {
  const path = text(value);
  if (!path) return "unknown";
  return (
    trimTrailingSeparators(path, "/\\").split(/[\\/]/).filter(Boolean).at(-1) ||
    "unknown"
  );
}

function parseJson(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  return value;
}

export class OpenMausBotParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly dataDir: string;
  private readonly queryRows: SqliteQueryRows;

  constructor(options: OpenMausBotParserOptions = {}) {
    this.dataDir = options.dataDir ?? getOpenMausBotDataDir();
    this.queryRows = options.queryRows ?? readSqliteRowsReadonly;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: this.dataDir,
    };
  }

  isInstalled(): boolean {
    return existsSync(this.dbPath);
  }

  listCacheInputs(): ParseCacheInputs | null {
    if (!existsSync(this.dbPath)) {
      return { sqliteDbs: [], files: [] };
    }
    const files: string[] = [];
    const botsPath = join(this.dataDir, "bots.json");
    if (existsSync(botsPath)) {
      files.push(botsPath);
    }
    const usageDir = join(this.dataDir, "usage");
    if (existsSync(usageDir)) {
      try {
        for (const entry of readdirSync(usageDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(".jsonl")) {
            files.push(join(usageDir, entry.name));
          }
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return null;
        }
      }
    }
    return { sqliteDbs: [this.dbPath], files };
  }

  private get dbPath(): string {
    return join(this.dataDir, "messages.db");
  }

  // messages.db is live WAL storage; bots.json and usage JSONL are additional
  // inputs, so this parser intentionally exposes no listSourceFiles().
  async parse(): Promise<ParseResult> {
    if (!this.isInstalled()) return { buckets: [], sessions: [] };

    let rows: Row[];
    try {
      rows = await this.queryRows<Row>(
        this.dbPath,
        `SELECT *, thread_id AS ${REQUIRED_THREAD_ID}, at AS ${REQUIRED_AT},
          role AS ${REQUIRED_ROLE}, kind AS ${REQUIRED_KIND} FROM messages`,
      );
    } catch (error) {
      process.stderr.write(
        `warn: openmausbot sqlite parse failed (${(error as Error).message})\n`,
      );
      return { buckets: [], sessions: [], incomplete: true };
    }

    let incomplete = false;
    let partial = false;
    const tasks = this.readBots();
    if (tasks === null) incomplete = true;
    const taskById = tasks ?? new Map<string, BotTask>();
    const usage = this.readUsageDirectory();
    incomplete ||= usage.incomplete;
    partial ||= usage.partial;

    const events: SessionEvent[] = [];
    const lastMessageAt = new Map<string, number>();
    const hasPrompt = new Set<string>();
    const seenTurns = new Set<string>();
    const sortedRows = rows
      .map((row) => {
        const timestamp = toTimestamp(row.at);
        return {
          row,
          timestamp,
          at: timestamp?.getTime() ?? 0,
          id: Number(row.id ?? 0),
        };
      })
      .sort((left, right) => left.at - right.at || left.id - right.id);

    for (const { row, timestamp } of sortedRows) {
      const threadId = text(row.thread_id);
      if (!threadId || !timestamp) continue;
      const role = text(row.role);
      const kind = text(row.kind);
      const project = taskById.get(threadId)?.project ?? "unknown";
      if (role === "user" && kind === "text") {
        hasPrompt.add(threadId);
        events.push({
          sessionId: threadId,
          source: TOOL_ID,
          project,
          timestamp,
          role: "user",
        });
      } else if (role === "bot" && kind === "text") {
        const message = parseJson(row.json);
        const turnId = isRecord(message) ? text(message.turnId) : "";
        if (turnId) {
          const key = `${threadId}:${turnId}`;
          if (seenTurns.has(key)) continue;
          seenTurns.add(key);
        } else if (!hasPrompt.has(threadId)) {
          continue;
        }
        events.push({
          sessionId: threadId,
          source: TOOL_ID,
          project,
          timestamp,
          role: "assistant",
        });
      } else {
        continue;
      }
      lastMessageAt.set(
        threadId,
        Math.max(lastMessageAt.get(threadId) ?? 0, timestamp.getTime()),
      );
    }

    const entries: TokenUsageEntry[] = [];
    const usageByThread = new Map<string, UsageRecord[]>();
    for (const record of usage.records) {
      if (!API_DRIVERS.has(record.driverKind)) continue;
      const threadId = record.threadId;
      const timestamp =
        record.timestamp ?? toTimestamp(lastMessageAt.get(threadId));
      if (!timestamp) continue;
      const task = taskById.get(threadId);
      const entry: TokenUsageEntry = {
        sessionId: threadId || undefined,
        source: TOOL_ID,
        model: record.model || "unknown",
        project: task?.project ?? "unknown",
        timestamp,
        // OpenMausBot's input is the whole prompt, including cache reads and
        // writes. CLI-driver rows never reach this branch: their CLI owns them.
        inputTokens: Math.max(0, record.input - record.cached - record.written),
        outputTokens: record.output,
        reasoningTokens: 0,
        cachedTokens: record.cached,
        cacheCreationTokens: record.written,
      };
      if (
        entry.inputTokens +
          entry.outputTokens +
          entry.cachedTokens +
          (entry.cacheCreationTokens ?? 0) ===
        0
      ) {
        continue;
      }
      entries.push(entry);
      if (!threadId) continue;
      const records = usageByThread.get(threadId) ?? [];
      records.push(record);
      usageByThread.set(threadId, records);
    }

    // Usage-only conversations still need a session, and a late ledger row
    // should extend the session's last activity without inventing user prompts.
    for (const [threadId, records] of usageByThread) {
      const latest = records.reduce(
        (max, record) =>
          record.timestamp && record.timestamp.getTime() > max
            ? record.timestamp.getTime()
            : max,
        lastMessageAt.get(threadId) ?? 0,
      );
      if (latest > (lastMessageAt.get(threadId) ?? 0)) {
        events.push({
          sessionId: threadId,
          source: TOOL_ID,
          project: taskById.get(threadId)?.project ?? "unknown",
          timestamp: new Date(latest),
          role: "assistant",
        });
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(events, entries),
      ...(incomplete ? { incomplete: true } : {}),
      ...(partial ? { partial: true } : {}),
    };
  }

  private readBots(): Map<string, BotTask> | null {
    const filePath = join(this.dataDir, "bots.json");
    if (!existsSync(filePath)) return new Map();
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("bots.json is not an array");
      const tasks = new Map<string, BotTask>();
      for (const bot of parsed) {
        if (!isRecord(bot) || !Array.isArray(bot.tasks)) continue;
        for (const task of bot.tasks) {
          if (!isRecord(task)) continue;
          const threadId = text(task.threadId);
          if (!threadId) continue;
          tasks.set(threadId, {
            threadId,
            project: projectName(task.cwd || bot.cwd),
          });
        }
      }
      return tasks;
    } catch (error) {
      process.stderr.write(
        `warn: openmausbot bots.json could not be read (${(error as Error).message})\n`,
      );
      return null;
    }
  }

  private readUsageDirectory(): {
    records: UsageRecord[];
    incomplete: boolean;
    partial: boolean;
  } {
    const usageDir = join(this.dataDir, "usage");
    if (!existsSync(usageDir)) {
      return { records: [], incomplete: false, partial: false };
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(usageDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return { records: [], incomplete: false, partial: false };
      }
      process.stderr.write(
        `warn: openmausbot usage directory could not be listed (${(error as Error).message})\n`,
      );
      return { records: [], incomplete: true, partial: false };
    }

    const records: UsageRecord[] = [];
    let incomplete = false;
    let partial = false;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const filePath = join(usageDir, entry.name);
      let content: string;
      try {
        content = readFileSync(filePath, "utf8");
      } catch (error) {
        incomplete = true;
        process.stderr.write(
          `warn: openmausbot usage file could not be read (${(error as Error).message})\n`,
        );
        continue;
      }
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed: unknown = JSON.parse(line);
          if (!isRecord(parsed)) {
            partial = true;
            continue;
          }
          records.push({
            threadId: text(parsed.threadId),
            driverKind: text(parsed.driverKind),
            model: text(parsed.model),
            input: tokenCount(parsed.input),
            output: tokenCount(parsed.output),
            cached: tokenCount(parsed.cachedInput),
            written: tokenCount(parsed.cacheWrite),
            timestamp: toTimestamp(parsed.at),
          });
        } catch {
          partial = true;
        }
      }
    }
    return { records, incomplete, partial };
  }
}

registerParser(new OpenMausBotParser());
