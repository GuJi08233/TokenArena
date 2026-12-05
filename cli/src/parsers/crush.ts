import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { readSqliteRowsReadonly } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "crush";
const TOOL_NAME = "Crush";

const DEFAULT_HOME_DIR = join(homedir(), ".local", "share", "crush");
const PROJECTS_FILE = "projects.json";
const DB_FILENAME = "crush.db";

interface CrushProject {
  path?: unknown;
  data_dir?: unknown;
}
interface CrushSessionRow {
  id: string;
  parentSessionId: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  updatedAt: number | null;
}

interface CrushMessageRow {
  sessionId: string;
  role: string;
  model: string | null;
  createdAt: number | null;
}

function getCrushHomeDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = [
    env.TOKEN_ARENA_CRUSH_HOME,
    env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "crush") : undefined,
    DEFAULT_HOME_DIR,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "crush") : undefined,
    env.APPDATA ? join(env.APPDATA, "crush") : undefined,
  ].filter((value): value is string => Boolean(value));

  return Array.from(new Set(dirs));
}

function asNonNegativeNumber(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function readProjectsFile(path: string): CrushProject[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!parsed || typeof parsed !== "object") return [];
    const projects = (parsed as { projects?: unknown }).projects;
    return Array.isArray(projects) ? projects : [];
  } catch {
    // A missing, locked, or corrupt projects.json must not fail the scan;
    // data dirs from other roots may still carry databases.
    return [];
  }
}

/**
 * Collect the crush.db paths this machine knows about.
 *
 * Crush keeps one database per project (default `.crush/crush.db` inside the
 * project), and a global projects.json indexing every registered project's
 * data dir. The index is authoritative: only projects registered on this
 * machine are listed there, so the parse covers exactly what Crush tracks.
 */
export function getCrushDbPaths(
  resolveHomeDirs: () => string[] = getCrushHomeDirs,
): string[] {
  const paths = new Set<string>();

  for (const homeDir of resolveHomeDirs()) {
    const projectsPath = join(homeDir, PROJECTS_FILE);
    if (!existsSync(projectsPath)) continue;
    for (const project of readProjectsFile(projectsPath)) {
      const dataDir =
        typeof project.data_dir === "string" && project.data_dir.trim()
          ? project.data_dir.trim()
          : null;
      if (!dataDir) continue;
      paths.add(join(dataDir, DB_FILENAME));
    }
  }

  return Array.from(paths);
}

/**
 * Direct data-dir override, mirroring Crush's own `--data-dir` flag.
 */
function getOverrideDbPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const explicit = env.TOKEN_ARENA_CRUSH_DATA_DIR?.trim();
  if (!explicit) return [];
  return [join(explicit, DB_FILENAME)];
}

export function getCrushProjectMap(
  resolveHomeDirs: () => string[] = getCrushHomeDirs,
): Map<string, string> {
  const map = new Map<string, string>();

  for (const homeDir of resolveHomeDirs()) {
    const projectsPath = join(homeDir, PROJECTS_FILE);
    if (!existsSync(projectsPath)) continue;
    for (const project of readProjectsFile(projectsPath)) {
      const dataDir =
        typeof project.data_dir === "string" && project.data_dir.trim()
          ? project.data_dir.trim()
          : null;
      const projectPath =
        typeof project.path === "string" && project.path.trim()
          ? project.path.trim()
          : null;
      if (!dataDir || !projectPath) continue;
      const dbPath = join(dataDir, DB_FILENAME);
      if (!map.has(dbPath)) {
        map.set(dbPath, projectPath);
      }
    }
  }

  return map;
}

export function resolveCrushProjectName(
  dbPath: string,
  indexedProjectPath?: string,
): string {
  if (indexedProjectPath) {
    const trimmed = indexedProjectPath.replace(/[\\/]+$/, "");
    const leaf = basename(trimmed);
    if (leaf && !/^[A-Za-z]:$/.test(leaf)) {
      return leaf;
    }
  }

  const dataDir = dirname(dbPath);
  const dataDirName = basename(dataDir);
  if (dataDirName === ".crush") {
    const parentName = basename(dirname(dataDir));
    if (parentName && !/^[A-Za-z]:$/.test(parentName)) {
      return parentName;
    }
  }

  return dataDirName && !/^[A-Za-z]:$/.test(dataDirName)
    ? dataDirName
    : "unknown";
}

export class CrushParser implements IParser {
  readonly tool: ToolDefinition;

  constructor(
    private readonly resolveDbPaths: () => string[] = () => [
      ...getOverrideDbPaths(),
      ...getCrushDbPaths(),
    ],
    private readonly queryRows?: (
      dbPath: string,
      query: string,
    ) => Promise<unknown[]>,
    private readonly resolveProjectMap: () => Map<string, string> = () =>
      getCrushProjectMap(),
  ) {
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: DEFAULT_HOME_DIR,
    };
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const projectMap = this.resolveProjectMap();
    let incomplete = false;

    for (const dbPath of new Set(this.resolveDbPaths())) {
      if (!existsSync(dbPath)) continue;
      try {
        const result = await this.parseDb(dbPath, projectMap);
        entries.push(...result.entries);
        sessionEvents.push(...result.sessionEvents);
      } catch (err) {
        // Partial evidence must not replace a complete remote snapshot.
        incomplete = true;
        process.stderr.write(
          `warn: crush parse failed for ${dbPath} (${(err as Error).message})\n`,
        );
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
      ...(incomplete ? { incomplete: true } : {}),
    };
  }

  isInstalled(): boolean {
    return this.resolveDbPaths().some((path) => existsSync(path));
  }

  listCacheInputs(): ParseCacheInputs {
    return {
      sqliteDbs: this.resolveDbPaths().filter((path) => existsSync(path)),
    };
  }

  private async parseDb(
    dbPath: string,
    projectMap: ReadonlyMap<string, string>,
  ): Promise<{
    entries: TokenUsageEntry[];
    sessionEvents: SessionEvent[];
  }> {
    const rows = await this.querySessions(dbPath);
    const messages = await this.queryMessages(dbPath);

    const project = resolveCrushProjectName(dbPath, projectMap.get(dbPath));

    const modelBySession = new Map<string, string>();
    const lastAssistantAtBySession = new Map<string, number>();
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      if (message.model) {
        modelBySession.set(message.sessionId, message.model);
      }
      const createdAt = asNonNegativeNumber(message.createdAt);
      if (createdAt !== null) {
        const current = lastAssistantAtBySession.get(message.sessionId);
        if (current === undefined || createdAt >= current) {
          lastAssistantAtBySession.set(message.sessionId, createdAt);
        }
      }
    }

    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];

    for (const row of rows) {
      const updatedAt = asNonNegativeNumber(row.updatedAt);
      if (updatedAt !== null) {
        sessionEvents.push({
          sessionId: row.id,
          source: TOOL_ID,
          project,
          timestamp: new Date(updatedAt * 1000),
          role: "assistant",
        });
      }

      const promptTokens = asNonNegativeNumber(row.promptTokens) ?? 0;
      const completionTokens = asNonNegativeNumber(row.completionTokens) ?? 0;
      if (promptTokens === 0 && completionTokens === 0) continue;

      // Crush stores per-session snapshot counters, not a per-turn ledger:
      // prompt_tokens is the final turn's full context (input + cache reads
      // + cache writes) and completion_tokens the final turn's output, both
      // overwritten after every request, with no breakdown of reasoning or
      // cache buckets. Attribute the snapshot to the session's last activity
      // so the 30-minute bucket lands where the session actually ended.
      const lastAssistantAt = lastAssistantAtBySession.get(row.id);
      const timestamp = new Date((lastAssistantAt ?? updatedAt ?? 0) * 1000);
      if (Number.isNaN(timestamp.getTime())) continue;

      entries.push({
        sessionId: row.id,
        source: TOOL_ID,
        model: modelBySession.get(row.id) || "unknown",
        project,
        timestamp,
        inputTokens: promptTokens,
        outputTokens: completionTokens,
        reasoningTokens: 0,
        cachedTokens: 0,
      });
    }

    return { entries, sessionEvents };
  }

  private async runQuery<T>(dbPath: string, query: string): Promise<T[]> {
    if (this.queryRows) {
      return (await this.queryRows(dbPath, query)) as T[];
    }
    return readSqliteRowsReadonly<T>(dbPath, query);
  }

  private async querySessions(dbPath: string): Promise<CrushSessionRow[]> {
    return this.runQuery<CrushSessionRow>(
      dbPath,
      `SELECT
      id,
      parent_session_id as parentSessionId,
      prompt_tokens as promptTokens,
      completion_tokens as completionTokens,
      updated_at as updatedAt
      FROM sessions`,
    );
  }

  private async queryMessages(dbPath: string): Promise<CrushMessageRow[]> {
    return this.runQuery<CrushMessageRow>(
      dbPath,
      `SELECT
      session_id as sessionId,
      role,
      model,
      created_at as createdAt
      FROM messages
      WHERE role IN ('user', 'assistant')`,
    );
  }
}

registerParser(new CrushParser());
