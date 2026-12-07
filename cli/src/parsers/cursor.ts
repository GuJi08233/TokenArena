import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import type { ParseResult, TokenUsageEntry } from "../domain/types";
import { getInsecureApiUrlReason } from "../infrastructure/api/url-policy";
import { trimTrailingSeparators } from "../infrastructure/fs/utils";
import { readSqliteRowsReadonly } from "../infrastructure/sqlite";
import { logger } from "../utils/logger";
import { registerParser } from "./registry";
import { safeTimestamp } from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const TOOL_ID = "cursor";
const TOOL_NAME = "Cursor";
const STATE_DB_RELATIVE = join("User", "globalStorage", "state.vscdb");
const ACCESS_TOKEN_KEY = "cursorAuth/accessToken";
const SESSION_COOKIE = "WorkosCursorSessionToken";
const FETCH_TIMEOUT_MS = 10_000;

function getDefaultStateDbPath(): string {
  if (process.platform === "darwin") {
    return join(
      homedir(),
      "Library",
      "Application Support",
      "Cursor",
      STATE_DB_RELATIVE,
    );
  }
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "Cursor", STATE_DB_RELATIVE);
  }
  const xdgConfigHome =
    process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(xdgConfigHome, "Cursor", STATE_DB_RELATIVE);
}

function getCursorStateDbPath(): string | null {
  const explicit = process.env.CURSOR_STATE_DB_PATH?.trim();
  if (explicit) {
    const resolved = resolve(explicit);
    return existsSync(resolved) ? resolved : null;
  }

  const configDirs = process.env.CURSOR_CONFIG_DIR?.trim();
  const candidates = configDirs
    ? configDirs
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
        .map((v) => {
          const r = resolve(v);
          return r.endsWith(".vscdb") ? r : join(r, STATE_DB_RELATIVE);
        })
    : [getDefaultStateDbPath()];

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

async function readAccessToken(dbPath: string): Promise<string | null> {
  const sql = `SELECT value FROM ItemTable WHERE key = '${ACCESS_TOKEN_KEY}' LIMIT 1`;
  const rows = await readSqliteRowsReadonly<{ value?: unknown }>(dbPath, sql);
  const value = rows[0]?.value;
  if (typeof value !== "string") return null;
  const token = value.trim();
  return token || null;
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const b64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=");
    const parsed = JSON.parse(
      Buffer.from(padded, "base64").toString("utf-8"),
    ) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function decodeJwtSub(token: string): string | null {
  const json = decodeJwtPayload(token);
  return typeof json?.sub === "string" ? json.sub.trim() : null;
}

export function isJwtExpired(token: string, nowMs = Date.now()): boolean {
  const json = decodeJwtPayload(token);
  return (
    typeof json?.exp === "number" &&
    Number.isFinite(json.exp) &&
    json.exp * 1000 <= nowMs
  );
}

export function resolveCursorWebBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const rawBaseUrl = env.CURSOR_WEB_BASE_URL?.trim() || "https://cursor.com";
  const insecureReason = getInsecureApiUrlReason(rawBaseUrl);
  if (insecureReason) {
    throw new Error(`Invalid CURSOR_WEB_BASE_URL: ${insecureReason}`);
  }
  return trimTrailingSeparators(rawBaseUrl);
}

async function fetchUsageCsv(token: string): Promise<string> {
  const baseUrl = resolveCursorWebBaseUrl();
  const url = `${baseUrl}/api/dashboard/export-usage-events-csv?strategy=tokens`;
  const sub = decodeJwtSub(token);
  const cookieValues = sub ? [token, `${sub}::${token}`] : [token];

  const attempts: Array<Record<string, string>> = [
    { Authorization: `Bearer ${token}` },
  ];
  for (const cv of cookieValues) {
    attempts.push({ Cookie: `${SESSION_COOKIE}=${cv}` });
    attempts.push({
      Authorization: `Bearer ${token}`,
      Cookie: `${SESSION_COOKIE}=${cv}`,
    });
  }

  const failures: string[] = [];
  for (const headers of attempts) {
    let resp: Response;
    try {
      resp = await fetch(url, {
        headers: { Accept: "text/csv,*/*;q=0.8", ...headers },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      const reason =
        e instanceof Error && e.name === "TimeoutError"
          ? "timeout"
          : `network: ${(e as Error).message}`;
      const err = new Error(`Cursor usage export skipped (${reason})`);
      (err as { skip?: boolean }).skip = true;
      throw err;
    }
    if (resp.ok) return await resp.text();
    failures.push(`${resp.status} ${resp.statusText}`);
  }

  throw new Error(`Cursor usage export auth failed (${failures.join("; ")})`);
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let field = "";
  let row: string[] = [];
  let inQuotes = false;
  let i = 0;

  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (c === "\r") {
      i++;
      continue;
    }
    if (c === "\n") {
      row.push(field);
      rows.push(row);
      field = "";
      row = [];
      i++;
      continue;
    }
    field += c;
    i++;
  }

  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function parseDate(value: string | undefined): Date | null {
  if (!value) return null;
  const t = String(value).trim();
  if (!t) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return safeTimestamp(`${t}T00:00:00Z`);
  return safeTimestamp(t);
}

function parseInt0(value: string | undefined): number {
  if (value == null) return 0;
  const n = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export interface CursorParserOptions {
  dbPath?: string;
  readToken?: (dbPath: string) => string | null | Promise<string | null>;
  fetchCsv?: (token: string) => Promise<string>;
}

function createToolDefinition(dbPath: string): ToolDefinition {
  return {
    id: TOOL_ID,
    name: TOOL_NAME,
    dataDir: dirname(dbPath),
  };
}

export class CursorParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly explicitDbPath?: string;
  private readonly readToken: (
    dbPath: string,
  ) => string | null | Promise<string | null>;
  private readonly fetchCsv: (token: string) => Promise<string>;

  constructor(options: CursorParserOptions = {}) {
    this.explicitDbPath = options.dbPath;
    this.readToken = options.readToken || readAccessToken;
    this.fetchCsv = options.fetchCsv || fetchUsageCsv;
    this.tool = createToolDefinition(options.dbPath ?? getDefaultStateDbPath());
  }

  private resolveDbPath(): string {
    if (this.explicitDbPath !== undefined) {
      return this.explicitDbPath;
    }
    return getCursorStateDbPath() || "";
  }

  async parse(): Promise<ParseResult> {
    const dbPath = this.resolveDbPath();
    if (!dbPath || !existsSync(dbPath)) {
      return { buckets: [], sessions: [] };
    }

    // Cursor usage lives only in its export. When the token DB or export cannot
    // be read, the scan says nothing about the usage; reported as an empty
    // success, a `--rebuild` or snapshot reset dropped all Cursor history.
    const unavailable = (reason: string): ParseResult => {
      logger.warn(`Cursor usage export unavailable (${reason}).`);
      return {
        buckets: [],
        sessions: [],
        incomplete: true,
        failureReason: reason,
      };
    };

    let token: string | null;
    try {
      token = await this.readToken(dbPath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return unavailable(`token db read failed: ${reason}`);
    }
    if (!token) return { buckets: [], sessions: [] };
    if (isJwtExpired(token)) {
      return unavailable(
        "Cursor login expired (JWT expired); sign in to Cursor to sync",
      );
    }

    let csv: string;
    try {
      csv = await this.fetchCsv(token);
    } catch (err) {
      if ((err as { skip?: boolean }).skip) {
        return unavailable((err as Error).message);
      }
      throw err;
    }

    const rows = parseCsv(csv);
    const header = (rows[0] ?? []).map((h) => h.trim());
    const idx = (name: string) => header.indexOf(name);
    const dateIdx = idx("Date");
    const modelIdx = idx("Model");
    const inputCacheWriteIdx = idx("Input (w/ Cache Write)");
    const inputNoCacheIdx = idx("Input (w/o Cache Write)");
    const cacheReadIdx = idx("Cache Read");
    const outputIdx = idx("Output Tokens");

    // Anything but the export's CSV, such as a sign-in page served with 200.
    if (dateIdx < 0 || modelIdx < 0) {
      return unavailable("unexpected response");
    }

    // A header with no rows is an account without usage.
    if (rows.length < 2) return { buckets: [], sessions: [] };

    const entries: TokenUsageEntry[] = [];
    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      if (row.length === 1 && row[0].trim() === "") continue;

      const timestamp = parseDate(row[dateIdx]);
      const model = row[modelIdx]?.trim();
      if (!timestamp || !model) continue;

      const inputCacheWrite =
        inputCacheWriteIdx >= 0 ? parseInt0(row[inputCacheWriteIdx]) : 0;
      const inputNoCache =
        inputNoCacheIdx >= 0 ? parseInt0(row[inputNoCacheIdx]) : 0;
      const cacheRead = cacheReadIdx >= 0 ? parseInt0(row[cacheReadIdx]) : 0;
      const output = outputIdx >= 0 ? parseInt0(row[outputIdx]) : 0;

      if (inputCacheWrite + inputNoCache + cacheRead + output === 0) continue;

      entries.push({
        source: TOOL_ID,
        model,
        project: "unknown",
        timestamp,
        inputTokens: inputNoCache,
        outputTokens: output,
        cachedTokens: cacheRead,
        cacheCreationTokens: inputCacheWrite,
        reasoningTokens: 0,
      });
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: [],
    };
  }

  isInstalled(): boolean {
    const dbPath = this.resolveDbPath();
    return Boolean(dbPath) && existsSync(dbPath);
  }
}

registerParser(new CursorParser());
