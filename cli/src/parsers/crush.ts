import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { withSqliteReadonlySession } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  parseOptionalTokenCount,
  safeTimestamp,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const TOOL_ID = "crush";
const TOOL_NAME = "Crush";

const DEFAULT_HOME_DIR = join(homedir(), ".local", "share", "crush");
const PROJECTS_FILE = "projects.json";
const DB_FILENAME = "crush.db";

const SESSIONS_QUERY = `SELECT
      id,
      parent_session_id as parentSessionId,
      prompt_tokens as promptTokens,
      completion_tokens as completionTokens,
      updated_at as updatedAt
      FROM sessions`;

const MESSAGES_QUERY = `SELECT
      session_id as sessionId,
      role,
      model,
      created_at as createdAt
      FROM messages
      WHERE role IN ('user', 'assistant')`;

interface CrushProject {
  path?: unknown;
  data_dir?: unknown;
}
interface CrushSessionRow {
  id: unknown;
  parentSessionId: unknown;
  promptTokens: unknown;
  completionTokens: unknown;
  updatedAt: unknown;
}

interface CrushMessageRow {
  sessionId: unknown;
  role: unknown;
  model: unknown;
  createdAt: unknown;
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

function getCrushProjectsFiles(
  resolveHomeDirs: () => string[] = getCrushHomeDirs,
): string[] {
  const files: string[] = [];
  for (const homeDir of resolveHomeDirs()) {
    const projectsPath = join(homeDir, PROJECTS_FILE);
    if (existsSync(projectsPath)) {
      files.push(projectsPath);
    }
  }
  return files;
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
    const leaf = extractProjectLeaf(indexedProjectPath, "");
    if (leaf) {
      return leaf;
    }
  }

  const dataDir = dirname(dbPath);
  const dataDirName = extractProjectLeaf(dataDir, "");
  if (dataDirName === ".crush") {
    const parentName = extractProjectLeaf(dirname(dataDir), "");
    if (parentName) {
      return parentName;
    }
  }

  return dataDirName || "unknown";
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
    private readonly resolveHomeDirs: () => string[] = getCrushHomeDirs,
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
    const files = getCrushProjectsFiles(this.resolveHomeDirs);
    const sqliteDbs = this.resolveDbPaths().filter((path) => existsSync(path));
    return {
      ...(files.length > 0 ? { files } : {}),
      sqliteDbs,
    };
  }

  private async parseDb(
    dbPath: string,
    projectMap: ReadonlyMap<string, string>,
  ): Promise<{
    entries: TokenUsageEntry[];
    sessionEvents: SessionEvent[];
  }> {
    const { rows, messages } = this.queryRows
      ? {
          rows: (await this.queryRows(
            dbPath,
            SESSIONS_QUERY,
          )) as CrushSessionRow[],
          messages: (await this.queryRows(
            dbPath,
            MESSAGES_QUERY,
          )) as CrushMessageRow[],
        }
      : await withSqliteReadonlySession(dbPath, (session) => ({
          rows: session.query<CrushSessionRow>(SESSIONS_QUERY),
          messages: session.query<CrushMessageRow>(MESSAGES_QUERY),
        }));

    const project = resolveCrushProjectName(dbPath, projectMap.get(dbPath));

    const modelBySession = new Map<string, string>();
    const lastAssistantAtBySession = new Map<string, Date>();
    const sessionsWithMessageEvents = new Set<string>();
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];

    for (const message of messages) {
      const sessionId =
        typeof message.sessionId === "string" && message.sessionId.trim()
          ? message.sessionId
          : null;
      if (!sessionId) continue;

      const role =
        message.role === "user" || message.role === "assistant"
          ? message.role
          : null;
      if (!role) continue;

      const createdAt = safeTimestamp(message.createdAt);
      if (createdAt) {
        sessionsWithMessageEvents.add(sessionId);
        sessionEvents.push({
          sessionId,
          source: TOOL_ID,
          project,
          timestamp: createdAt,
          role,
        });
      }

      if (role !== "assistant") continue;
      if (typeof message.model === "string" && message.model.trim()) {
        modelBySession.set(sessionId, message.model.trim());
      }
      if (createdAt) {
        const current = lastAssistantAtBySession.get(sessionId);
        if (current === undefined || createdAt.getTime() >= current.getTime()) {
          lastAssistantAtBySession.set(sessionId, createdAt);
        }
      }
    }

    for (const row of rows) {
      const sessionId =
        typeof row.id === "string" && row.id.trim() ? row.id : null;
      if (!sessionId) continue;

      const updatedAt = safeTimestamp(row.updatedAt);
      if (updatedAt && !sessionsWithMessageEvents.has(sessionId)) {
        sessionEvents.push({
          sessionId,
          source: TOOL_ID,
          project,
          timestamp: updatedAt,
          role: "assistant",
        });
      }

      const promptTokens = parseOptionalTokenCount(row.promptTokens) ?? 0;
      const completionTokens =
        parseOptionalTokenCount(row.completionTokens) ?? 0;
      if (promptTokens === 0 && completionTokens === 0) continue;

      // Crush stores per-session snapshot counters, not a per-turn ledger:
      // prompt_tokens is the final turn's full context (input + cache reads
      // + cache writes) and completion_tokens the final turn's output, both
      // overwritten after every request, with no breakdown of reasoning or
      // cache buckets. Attribute the snapshot to the session's last activity
      // so the 30-minute bucket lands where the session actually ended.
      const timestamp = lastAssistantAtBySession.get(sessionId) ?? updatedAt;
      if (!timestamp) continue;

      entries.push({
        sessionId,
        source: TOOL_ID,
        model: modelBySession.get(sessionId) || "unknown",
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
}

registerParser(new CrushParser());
