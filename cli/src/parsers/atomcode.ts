import { existsSync, realpathSync } from "node:fs";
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
  extractSessionId,
  findJsonlFiles,
  readFileSafe,
} from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "atomcode";
const TOOL_NAME = "AtomCode";
const DEFAULT_SESSIONS_DIR = join(homedir(), ".atomcode", "sessions");

interface AtomCodeModelUsage {
  model_id?: unknown;
  tokens?: {
    input?: unknown;
    output?: unknown;
    cached_input?: unknown;
  };
}

interface AtomCodeTurnStats {
  turn_id?: unknown;
  model_usage?: AtomCodeModelUsage[];
}

interface AtomCodeMeta {
  id?: unknown;
  working_dir?: unknown;
  turn_stats?: AtomCodeTurnStats[];
}

interface AtomCodeEvent {
  ts?: unknown;
  session_id?: unknown;
  turn_id?: unknown;
  user?: unknown;
  assistant?: unknown;
  usage?: {
    prompt?: unknown;
    completion?: unknown;
    cached?: unknown;
  };
}

function canonicalizeDirs(rawDirs: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const raw of rawDirs) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    let key = trimmed;
    if (existsSync(trimmed)) {
      try {
        key = realpathSync(trimmed);
      } catch {
        // Keep the original path if realpath fails.
      }
    }
    if (process.platform === "win32") key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(trimmed);
  }

  return unique;
}

function getAtomCodeSessionsDirs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const customDir = env.TOKEN_ARENA_ATOMCODE_DIR?.trim();
  const atomHome = env.ATOMCODE_HOME?.trim();
  return canonicalizeDirs([
    customDir,
    atomHome ? join(atomHome, "sessions") : undefined,
    DEFAULT_SESSIONS_DIR,
  ]);
}

function parseMeta(content: string | null): {
  meta: AtomCodeMeta | null;
  corrupt: boolean;
} {
  if (!content) return { meta: null, corrupt: false };
  try {
    const parsed: unknown = JSON.parse(stripUtf8Bom(content));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { meta: parsed as AtomCodeMeta, corrupt: false };
    }
    return { meta: null, corrupt: true };
  } catch {
    return { meta: null, corrupt: true };
  }
}

function parseEventLines(content: string): {
  rows: AtomCodeEvent[];
  partial: boolean;
} {
  const rows: AtomCodeEvent[] = [];
  let partial = false;
  for (const line of stripUtf8Bom(content).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as AtomCodeEvent);
      } else {
        partial = true;
      }
    } catch {
      partial = true;
    }
  }
  return { rows, partial };
}

interface TurnModelIndex {
  byTurnId: Map<string, string>;
  latestModel: string;
}

function buildTurnModelIndex(meta: AtomCodeMeta | null): TurnModelIndex {
  const byTurnId = new Map<string, string>();
  let latestModel = "unknown";

  for (const turn of meta?.turn_stats ?? []) {
    if (!turn || typeof turn !== "object") continue;
    let turnModel: string | null = null;
    for (const usage of turn.model_usage ?? []) {
      if (
        usage &&
        typeof usage.model_id === "string" &&
        usage.model_id.trim()
      ) {
        turnModel = usage.model_id.trim();
        break;
      }
    }
    if (!turnModel) continue;
    latestModel = turnModel;
    if (
      (typeof turn.turn_id === "number" && Number.isFinite(turn.turn_id)) ||
      (typeof turn.turn_id === "string" && turn.turn_id.trim())
    ) {
      byTurnId.set(String(turn.turn_id).trim(), turnModel);
    }
  }

  return { byTurnId, latestModel };
}

function getMetaProject(meta: AtomCodeMeta | null): string {
  return extractProjectLeaf(
    typeof meta?.working_dir === "string" ? meta.working_dir : undefined,
  );
}

export class AtomCodeParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly sessionsDirs: string[];

  constructor(sessionsDir?: string) {
    this.sessionsDirs = sessionsDir
      ? canonicalizeDirs([sessionsDir])
      : getAtomCodeSessionsDirs();
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir: this.sessionsDirs[0] ?? DEFAULT_SESSIONS_DIR,
    };
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const seenEntryKeys = new Set<string>();
    let partial = false;

    for (const sessionsDir of this.sessionsDirs) {
      for (const filePath of findJsonlFiles(sessionsDir)) {
        const content = readFileSafe(filePath);
        if (content === null) {
          if (existsSync(filePath)) partial = true;
          continue;
        }
        if (!content) continue;

        const parsedLines = parseEventLines(content);
        partial ||= parsedLines.partial;
        const rows = parsedLines.rows;
        if (rows.length === 0) continue;

        const fallbackSessionId = extractSessionId(filePath);
        const metaPath = filePath.replace(/\.jsonl$/, ".meta");
        const metaRaw = readFileSafe(metaPath);
        if (metaRaw === null && existsSync(metaPath)) {
          partial = true;
        }
        const metaResult = parseMeta(metaRaw);
        if (metaResult.corrupt) {
          partial = true;
        }
        const meta = metaResult.meta;
        const project = getMetaProject(meta);
        const turnModels = buildTurnModelIndex(meta);
        let latestKnownModel: string | null = null;

        for (const row of rows) {
          const sessionId =
            typeof row.session_id === "string" && row.session_id
              ? row.session_id
              : fallbackSessionId;
          const timestamp = safeTimestamp(row.ts);
          if (!timestamp) continue;

          if (row.user !== undefined && row.user !== null) {
            sessionEvents.push({
              sessionId,
              source: TOOL_ID,
              project,
              timestamp,
              role: "user",
            });
          }
          if (row.assistant !== undefined && row.assistant !== null) {
            sessionEvents.push({
              sessionId,
              source: TOOL_ID,
              project,
              timestamp,
              role: "assistant",
            });
          }

          const turnKey =
            (typeof row.turn_id === "number" && Number.isFinite(row.turn_id)) ||
            (typeof row.turn_id === "string" && row.turn_id.trim())
              ? String(row.turn_id).trim()
              : null;
          const matchedModel = turnKey
            ? turnModels.byTurnId.get(turnKey)
            : undefined;
          if (matchedModel) {
            latestKnownModel = matchedModel;
          }
          const model =
            matchedModel ?? latestKnownModel ?? turnModels.latestModel;

          const usage = row.usage;
          if (!usage || typeof usage !== "object") continue;

          const prompt = safeTokenCount(usage.prompt);
          const completion = safeTokenCount(usage.completion);
          const cached = safeTokenCount(usage.cached);
          // usage.prompt includes the cached input portion.
          const inputTokens = Math.max(0, prompt - cached);

          if (inputTokens + completion + cached === 0) {
            continue;
          }

          const entryKey = [
            sessionId,
            timestamp.toISOString(),
            model,
            inputTokens,
            completion,
            cached,
          ].join("|");
          if (seenEntryKeys.has(entryKey)) {
            continue;
          }
          seenEntryKeys.add(entryKey);

          entries.push({
            sessionId,
            source: TOOL_ID,
            model,
            project,
            timestamp,
            inputTokens,
            outputTokens: completion,
            reasoningTokens: 0,
            cachedTokens: cached,
          });
        }
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
      ...(partial ? { partial: true } : {}),
    };
  }

  listSourceFiles(): string[] {
    const files: string[] = [];
    for (const sessionsDir of this.sessionsDirs) {
      for (const filePath of findJsonlFiles(sessionsDir)) {
        files.push(filePath);
        const metaPath = filePath.replace(/\.jsonl$/, ".meta");
        if (existsSync(metaPath)) {
          files.push(metaPath);
        }
      }
    }
    return files;
  }

  isInstalled(): boolean {
    return this.sessionsDirs.some((dir) => existsSync(dir));
  }
}

registerParser(new AtomCodeParser());
