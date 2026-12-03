import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import type { ParseResult, TokenUsageEntry } from "../domain/types";
import { getSqliteCliCandidates } from "../infrastructure/sqlite";
import { registerParser } from "./registry";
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

const TOOL: ToolDefinition = {
  id: "kiro",
  name: "Kiro",
  dataDir: getDefaultBasePath(),
};

function getKiroBasePath(): string | null {
  const explicit = process.env.KIRO_BASE_PATH?.trim();
  if (explicit) {
    const r = resolve(explicit);
    return existsSync(r) ? r : null;
  }
  const def = getDefaultBasePath();
  return existsSync(def) ? def : null;
}

function isLockError(err: unknown): boolean {
  return (
    err instanceof Error &&
    typeof err.message === "string" &&
    /database is locked/i.test(err.message)
  );
}

const TOKENS_SQL =
  "SELECT id, model, tokens_prompt, tokens_generated, timestamp " +
  "FROM tokens_generated " +
  "WHERE tokens_prompt > 0 OR tokens_generated > 0 " +
  "ORDER BY id ASC";

function queryDb(dbPath: string, sql: string): unknown[] {
  const [command] = getSqliteCliCandidates();
  if (!command) {
    // Same shape as the spawn error, which `parse()` turns into a hint.
    throw new Error("spawnSync sqlite3 ENOENT");
  }

  const out = execFileSync(command, ["-json", dbPath, sql], {
    encoding: "utf-8",
    maxBuffer: 100 * 1024 * 1024,
    timeout: 30000,
  });
  const trimmed = out.trim();
  if (!trimmed || trimmed === "[]") return [];
  return JSON.parse(trimmed) as unknown[];
}

interface DbRow {
  id: number;
  model: string;
  tokens_prompt: number;
  tokens_generated: number;
  timestamp: string;
}

function readDb(dbPath: string): DbRow[] {
  try {
    return queryDb(dbPath, TOKENS_SQL) as DbRow[];
  } catch (err) {
    if (!isLockError(err)) throw err;
    const snapshotDir = mkdtempSync(join(tmpdir(), "vibe-usage-kiro-"));
    const queryPath = join(snapshotDir, "devdata.sqlite");
    copyFileSync(dbPath, queryPath);
    for (const suffix of ["-shm", "-wal"]) {
      const companion = `${dbPath}${suffix}`;
      if (existsSync(companion))
        copyFileSync(companion, `${queryPath}${suffix}`);
    }
    try {
      return queryDb(queryPath, TOKENS_SQL) as DbRow[];
    } finally {
      rmSync(snapshotDir, { recursive: true, force: true });
    }
  }
}

interface JsonlRow {
  model?: string;
  promptTokens?: number;
  generatedTokens?: number;
}

function readJsonl(jsonlPath: string): DbRow[] {
  let raw: string;
  try {
    raw = readFileSync(jsonlPath, "utf-8");
  } catch {
    return [];
  }
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  let mtime: Date;
  try {
    mtime = statSync(jsonlPath).mtime;
  } catch {
    mtime = new Date();
  }
  const ts = mtime
    .toISOString()
    .replace("T", " ")
    .replace("Z", "")
    .slice(0, 19);

  const rows: DbRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    try {
      const obj = JSON.parse(lines[i]) as JsonlRow;
      rows.push({
        id: i + 1,
        model: obj.model || "agent",
        tokens_prompt: obj.promptTokens || 0,
        tokens_generated: obj.generatedTokens || 0,
        timestamp: ts,
      });
    } catch {
      // skip malformed lines
    }
  }
  return rows;
}

interface ModelWindow {
  startMs: number;
  endMs: number;
  /** Running maximum of `endMs` over indices `0..i` for pruned interval lookup. */
  prefixMaxEndMs: number;
  model: string;
}

const MODEL_WINDOW_TOLERANCE_MS = 10 * 60 * 1000;

function buildModelTimeline(base: string): ModelWindow[] {
  const timeline: ModelWindow[] = [];
  let entries: import("node:fs").Dirent[];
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
        const startMs = Number(meta.startTime);
        const endMs = Number(meta.endTime || meta.startTime);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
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

function resolveModel(timeline: ModelWindow[], ts: Date): string | null {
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
      if (d <= bestDist) {
        // Break ties in favor of earlier index to match linear-scan order.
        if (d < bestDist || best === null) {
          bestDist = d;
          best = e.model;
        }
      }
    }
  }

  if (enclosingModel !== null) {
    return enclosingModel;
  }

  // Check windows starting after t that are within bestDist.
  for (let i = lo; i < timeline.length; i++) {
    const e = timeline[i];
    const d = e.startMs - t;
    if (d >= bestDist) break;
    bestDist = d;
    best = e.model;
  }

  return bestDist < MODEL_WINDOW_TOLERANCE_MS ? best : null;
}

function normalizeModelName(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === trimmed.toLowerCase() && trimmed.includes("-"))
    return trimmed;
  const cleaned = trimmed
    .replace(/_\d{8}_V\d+_\d+$/i, "")
    .replace(/_V\d+$/i, "")
    .toLowerCase()
    .replace(/_/g, "-");
  return cleaned || null;
}

function parseDbTimestamp(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(`${String(value).trim().replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

class KiroParser implements IParser {
  readonly tool = TOOL;

  async parse(): Promise<ParseResult> {
    const base = getKiroBasePath();
    if (!base) return { buckets: [], sessions: [] };

    const dbPath = join(base, "dev_data", "devdata.sqlite");
    const jsonlPath = join(base, "dev_data", "tokens_generated.jsonl");

    let rows: DbRow[];
    try {
      if (existsSync(dbPath)) {
        rows = readDb(dbPath);
      } else if (existsSync(jsonlPath)) {
        rows = readJsonl(jsonlPath);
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

    if (!rows.length) return { buckets: [], sessions: [] };

    const timeline = buildModelTimeline(base);
    const entries: TokenUsageEntry[] = [];

    for (const row of rows) {
      const inputTokens = Math.max(0, Number(row.tokens_prompt) || 0);
      const outputTokens = Math.max(0, Number(row.tokens_generated) || 0);
      if (inputTokens === 0 && outputTokens === 0) continue;
      const timestamp = parseDbTimestamp(row.timestamp);
      if (!timestamp) continue;

      let model = normalizeModelName(resolveModel(timeline, timestamp));
      if (!model) {
        const literal = (row.model || "").trim();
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

    return { buckets: aggregateToBuckets(entries), sessions: [] };
  }

  isInstalled(): boolean {
    return getKiroBasePath() !== null;
  }

  listCacheInputs(): ParseCacheInputs {
    const base = getKiroBasePath();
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
