import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import type { ParseResult, TokenUsageEntry } from "../domain/types";
import { readSqliteRowsReadonly } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
import {
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ParseCacheInputs, ToolDefinition } from "./types";

const KIROAGENT_RELATIVE = join("User", "globalStorage", "kiro.kiroagent");

function getDefaultBasePath(): string {
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "Kiro",
      KIROAGENT_RELATIVE,
    );
  }
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "Kiro", KIROAGENT_RELATIVE);
  }
  const xdgConfigHome =
    process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(xdgConfigHome, "Kiro", KIROAGENT_RELATIVE);
}

function getKiroBasePath(): string | null {
  const explicit = process.env.KIRO_BASE_PATH?.trim();
  if (explicit) {
    const r = resolve(explicit);
    return existsSync(r) ? r : null;
  }
  const def = getDefaultBasePath();
  return existsSync(def) ? def : null;
}

const TOKENS_SQL =
  "SELECT id, model, tokens_prompt, tokens_generated, timestamp " +
  "FROM tokens_generated " +
  "WHERE tokens_prompt > 0 OR tokens_generated > 0 " +
  "ORDER BY id ASC";

interface DbRow {
  id?: unknown;
  model?: unknown;
  tokens_prompt?: unknown;
  tokens_generated?: unknown;
  timestamp?: unknown;
}

async function readDb(dbPath: string): Promise<DbRow[]> {
  return readSqliteRowsReadonly<DbRow>(dbPath, TOKENS_SQL);
}

interface JsonlRow {
  model?: unknown;
  promptTokens?: unknown;
  generatedTokens?: unknown;
  tokens_prompt?: unknown;
  tokens_generated?: unknown;
  timestamp?: unknown;
  createdAt?: unknown;
  created_at?: unknown;
  time?: unknown;
}

function readJsonl(jsonlPath: string): { rows: DbRow[]; partial: boolean } {
  let raw: string;
  try {
    raw = readFileSync(jsonlPath, "utf-8");
  } catch {
    return { rows: [], partial: existsSync(jsonlPath) };
  }
  const lines = stripUtf8Bom(raw)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { rows: [], partial: false };

  let fallbackTimestamp: string | null = null;
  try {
    const mtime = safeTimestamp(statSync(jsonlPath).mtime);
    if (mtime) {
      fallbackTimestamp = mtime.toISOString();
    }
  } catch {
    // Never fabricate Date.now(); only rows with an explicit timestamp survive.
  }

  const rows: DbRow[] = [];
  let partial = false;
  for (let i = 0; i < lines.length; i++) {
    try {
      const parsed: unknown = JSON.parse(lines[i]);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        partial = true;
        continue;
      }
      const obj = parsed as JsonlRow;
      const timestamp =
        obj.timestamp ??
        obj.createdAt ??
        obj.created_at ??
        obj.time ??
        fallbackTimestamp;
      rows.push({
        id: i + 1,
        model:
          typeof obj.model === "string" && obj.model.trim()
            ? obj.model
            : "agent",
        tokens_prompt: safeTokenCount(obj.promptTokens ?? obj.tokens_prompt),
        tokens_generated: safeTokenCount(
          obj.generatedTokens ?? obj.tokens_generated,
        ),
        timestamp,
      });
    } catch {
      partial = true;
    }
  }
  return { rows, partial };
}

export interface ModelWindow {
  startMs: number;
  endMs: number;
  /** Running maximum of `endMs` over indices `0..i` for pruned interval lookup. */
  prefixMaxEndMs: number;
  model: string;
}

const MODEL_WINDOW_TOLERANCE_MS = 10 * 60 * 1000;

function buildModelTimeline(base: string): ModelWindow[] {
  const timeline: ModelWindow[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return timeline;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "dev_data") continue;
    const dirPath = join(base, entry.name);
    let files: string[];
    try {
      files = readdirSync(dirPath).filter((f) => f.endsWith(".chat"));
    } catch {
      continue;
    }
    for (const file of files) {
      try {
        const data = JSON.parse(readFileSync(join(dirPath, file), "utf-8"));
        const meta = data?.metadata;
        if (!meta?.modelId || !meta?.startTime) continue;
        const startDate = parseDbTimestamp(meta.startTime);
        if (!startDate) continue;
        const startMs = startDate.getTime();
        const endDate = parseDbTimestamp(meta.endTime ?? meta.startTime);
        const endMs = endDate ? Math.max(startMs, endDate.getTime()) : startMs;
        timeline.push({
          startMs,
          endMs,
          prefixMaxEndMs: endMs,
          model: String(meta.modelId),
        });
      } catch {
        // skip unreadable / malformed chat files
      }
    }
  }
  timeline.sort((a, b) => a.startMs - b.startMs);
  let runningMaxEnd = -Infinity;
  for (const window of timeline) {
    if (window.endMs > runningMaxEnd) {
      runningMaxEnd = window.endMs;
    }
    window.prefixMaxEndMs = runningMaxEnd;
  }
  return timeline;
}

export function resolveModel(timeline: ModelWindow[], ts: Date): string | null {
  if (!timeline.length) return null;
  const t = ts.getTime();
  if (!Number.isFinite(t)) return null;

  // Binary search for the first window with startMs > t.
  let lo = 0;
  let hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (timeline[mid].startMs <= t) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  let best: string | null = null;
  let bestDist = MODEL_WINDOW_TOLERANCE_MS;
  let enclosingModel: string | null = null;

  // Scan left while prefixMaxEndMs can still enclose t or lie within tolerance.
  for (let i = lo - 1; i >= 0; i--) {
    const e = timeline[i];
    if (e.prefixMaxEndMs < t - bestDist) break;
    if (t >= e.startMs && t <= e.endMs) {
      // Keep the earliest enclosing window to match linear-scan precedence.
      enclosingModel = e.model;
      bestDist = 0;
    } else if (enclosingModel === null) {
      const d = Math.min(Math.abs(t - e.startMs), Math.abs(t - e.endMs));
      if (d < MODEL_WINDOW_TOLERANCE_MS && d <= bestDist) {
        // Scanning right-to-left: overwrite on equal distance so ties break in
        // favor of the earlier index, matching linear-scan order.
        bestDist = d;
        best = e.model;
      }
    }
  }

  if (enclosingModel !== null) {
    return enclosingModel;
  }

  // Check windows starting after t that are within bestDist (strict `<` so
  // ties break in favor of earlier indices).
  for (let i = lo; i < timeline.length; i++) {
    const e = timeline[i];
    const d = e.startMs - t;
    if (d >= bestDist) break;
    bestDist = d;
    best = e.model;
  }

  return bestDist < MODEL_WINDOW_TOLERANCE_MS ? best : null;
}

export function normalizeModelName(
  raw: string | null | undefined,
): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === trimmed.toLowerCase() && trimmed.includes("-")) {
    const cleaned = trimmed
      .replace(/-\d{8}-v\d+(?::\d+)?$/i, "")
      .replace(/-v\d+:\d+$/i, "");
    return cleaned || null;
  }
  const cleaned = trimmed
    .replace(/_\d{8}_V\d+(?:[_:]\d+)?$/i, "")
    .replace(/_V\d+(?:[_:]\d+)?$/i, "")
    .toLowerCase()
    .replace(/_/g, "-");
  return cleaned || null;
}

export function parseDbTimestamp(value: unknown): Date | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
      return safeTimestamp(`${trimmed.replace(" ", "T")}Z`);
    }
    return safeTimestamp(trimmed);
  }
  return safeTimestamp(value);
}

export interface KiroParserOptions {
  basePath?: string;
}

export class KiroParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly explicitBasePath?: string;

  constructor(options: KiroParserOptions = {}) {
    this.explicitBasePath = options.basePath;
    this.tool = {
      id: "kiro",
      name: "Kiro",
      dataDir: options.basePath ?? getDefaultBasePath(),
    };
  }

  private resolveBasePath(): string | null {
    if (this.explicitBasePath !== undefined) {
      return existsSync(this.explicitBasePath) ? this.explicitBasePath : null;
    }
    return getKiroBasePath();
  }

  async parse(): Promise<ParseResult> {
    const base = this.resolveBasePath();
    if (!base) return { buckets: [], sessions: [] };

    const dbPath = join(base, "dev_data", "devdata.sqlite");
    const jsonlPath = join(base, "dev_data", "tokens_generated.jsonl");

    let rows: DbRow[];
    let partial = false;
    try {
      if (existsSync(dbPath)) {
        rows = await readDb(dbPath);
      } else if (existsSync(jsonlPath)) {
        const jsonlResult = readJsonl(jsonlPath);
        rows = jsonlResult.rows;
        partial = jsonlResult.partial;
      } else {
        return { buckets: [], sessions: [] };
      }
    } catch (err) {
      if (
        err instanceof Error &&
        typeof err.message === "string" &&
        err.message.includes("ENOENT")
      ) {
        throw new Error(
          "sqlite3 CLI not found. Install sqlite3 to sync Kiro data.",
        );
      }
      throw err;
    }

    if (!rows.length) {
      return {
        buckets: [],
        sessions: [],
        ...(partial ? { partial: true } : {}),
      };
    }

    const timeline = buildModelTimeline(base);
    const entries: TokenUsageEntry[] = [];

    for (const row of rows) {
      const inputTokens = safeTokenCount(row.tokens_prompt);
      const outputTokens = safeTokenCount(row.tokens_generated);
      if (inputTokens === 0 && outputTokens === 0) continue;
      const timestamp = parseDbTimestamp(row.timestamp);
      if (!timestamp) continue;

      let model = normalizeModelName(resolveModel(timeline, timestamp));
      if (!model) {
        const literal = typeof row.model === "string" ? row.model.trim() : "";
        if (literal && literal.toLowerCase() !== "agent") {
          model = normalizeModelName(literal);
        }
      }
      if (!model) model = "kiro-agent";

      entries.push({
        source: "kiro",
        model,
        project: "unknown",
        timestamp,
        inputTokens,
        outputTokens,
        reasoningTokens: 0,
        cachedTokens: 0,
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: [],
      ...(partial ? { partial: true } : {}),
    };
  }

  isInstalled(): boolean {
    return this.resolveBasePath() !== null;
  }

  listCacheInputs(): ParseCacheInputs {
    const base = this.resolveBasePath();
    if (!base) return { sqliteDbs: [], files: [] };

    const dbPath = join(base, "dev_data", "devdata.sqlite");
    const jsonlPath = join(base, "dev_data", "tokens_generated.jsonl");
    const sqliteDbs: string[] = [];
    const files: string[] = [];

    if (existsSync(dbPath)) {
      sqliteDbs.push(dbPath);
    } else if (existsSync(jsonlPath)) {
      files.push(jsonlPath);
    } else {
      return { sqliteDbs: [], files: [] };
    }

    try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "dev_data") continue;
        const dirPath = join(base, entry.name);
        try {
          for (const file of readdirSync(dirPath)) {
            if (file.endsWith(".chat")) {
              files.push(join(dirPath, file));
            }
          }
        } catch {
          // Ignore unreadable chat directories.
        }
      }
    } catch {
      // Ignore unreadable base directory.
    }

    return { sqliteDbs, files };
  }
}

registerParser(new KiroParser());
