import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  sep,
  win32,
} from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import { hasInvalidTokenCounts } from "../domain/token-usage";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import {
  readFileSafe,
  trimTrailingSeparators,
} from "../infrastructure/fs/utils";
import { withSqliteReadonlySession } from "../infrastructure/sqlite";
import {
  computeFileFingerprint,
  computeWalDbFingerprint,
} from "../services/parse-cache";
import { registerParser } from "./registry";
import {
  type AntigravityConversationSummary,
  computeAntigravityStepTiming,
  extractAntigravityGeneratorTiming,
  extractAntigravityStepTimestamps,
  loadAntigravitySummaries,
  type RequestTiming,
  resolveSummaryProject,
} from "./shared/antigravity-meta";
import { safeTimestamp } from "./shared/parsing-utils";
import {
  decodeProtobuf,
  getProtobufMessage,
  getProtobufVarint,
} from "./shared/protobuf";
import type {
  FileParseCache,
  IParser,
  ParseCacheInputs,
  ToolDefinition,
} from "./types";

const TOOL_ID = "agy";
const TOOL_NAME = "Antigravity CLI";
const TRANSCRIPT_FILENAME = "transcript_full.jsonl";

type JsonRecord = Record<string, unknown>;

interface AgyRecord {
  step_index?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  content?: unknown;
  cwd?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  cache_read_tokens?: unknown;
  cache_write_tokens?: unknown;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function getString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function tokenCount(value: unknown): number {
  if (value == null) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Number.NaN;
}

function parseTimestamp(value: unknown): Date | null {
  return safeTimestamp(value);
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return join(home, value.slice(2));
  }
  return value;
}

function t3CodeHome(env: NodeJS.ProcessEnv, home: string): string | null {
  const configured = env.T3CODE_HOME?.trim();
  if (!configured) return null;
  const expanded = expandHome(configured, home);
  return isAbsolute(expanded) || win32.isAbsolute(expanded) ? expanded : null;
}

function t3BrainRoots(base: string): string[] {
  const roots: string[] = [];
  for (const stateDir of ["userdata", "dev"]) {
    const instances = join(base, stateDir, "providers", "antigravity");
    try {
      for (const entry of readdirSync(instances, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        roots.push(join(instances, entry.name, "antigravity-acp", "brain"));
      }
    } catch {
      // Missing T3 Code state is normal.
    }
  }
  return roots.sort();
}

function canonicalPathKey(value: string): string {
  let key = value;
  if (existsSync(value)) {
    try {
      key = realpathSync(value);
    } catch {
      // Missing paths still need a stable key for deduplication and root checks.
    }
  }
  return process.platform === "win32" ? key.toLowerCase() : key;
}

function uniqueRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    const key = canonicalPathKey(root);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(root);
  }
  return result;
}

export function getAgyBrainRoots(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
): string[] {
  const roots = [
    "antigravity-cli",
    "antigravity",
    "antigravity-ide",
    "antigravity-acp",
  ].map((appDir) => join(home, ".gemini", appDir, "brain"));

  // CC Switch API-key profiles privateise agy's Gemini directory.
  const profiles = join(home, ".cc-switch", "agy");
  try {
    const profileDirs = readdirSync(profiles, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));
    for (const name of profileDirs) {
      roots.push(join(profiles, name, "antigravity-cli", "brain"));
    }
  } catch {
    // No private profiles.
  }

  const customT3Home = t3CodeHome(env, home);
  roots.push(...t3BrainRoots(customT3Home ?? join(home, ".t3")));
  return uniqueRoots(roots);
}

function pathLeaf(value: string): string {
  return (
    trimTrailingSeparators(value, "/\\")
      .split(/[\\/]/)
      .filter(Boolean)
      .at(-1) || ""
  );
}

function trimWrappingChar(value: string, char: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === char) start++;
  while (end > start && value[end - 1] === char) end--;
  return value.slice(start, end);
}

/** Keep the model name stable while retaining effort/thinking suffixes. */
export function normalizeAgyModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed.includes(" ")) return trimmed;
  return trimmed
    .toLowerCase()
    .replace(/ \(/g, "-")
    .replace(/[()]/g, "")
    .split(/\s+/)
    .join("-");
}

function extractSettingsChangeRegion(content: string): string | null {
  const openTag = "<USER_SETTINGS_CHANGE>";
  const openIndex = content.lastIndexOf(openTag);
  if (openIndex >= 0) {
    const afterOpen = content.slice(openIndex + openTag.length);
    const closeIndex = afterOpen.indexOf("</USER_SETTINGS_CHANGE>");
    return closeIndex >= 0 ? afterOpen.slice(0, closeIndex) : afterOpen;
  }
  // Never infer a model switch from ordinary user prompts wrapped in
  // <USER_REQUEST> when no <USER_SETTINGS_CHANGE> block is present.
  if (content.includes("<USER_REQUEST>")) return null;
  return content;
}

/** agy records model changes as a USER_INPUT settings notice. */
export function modelFromSettingsChange(content: string): string | null {
  const region = extractSettingsChangeRegion(content);
  if (!region) return null;
  const noticeIndex = region.toLowerCase().indexOf("changed setting");
  if (noticeIndex < 0) return null;
  const start = region.indexOf("Model Selection", noticeIndex);
  if (start < 0) return null;
  const rest = region.slice(start);
  const to = rest.indexOf(" to ");
  if (to < 0) return null;
  const tail = rest.slice(to + 4);
  let end = tail.length;
  if (tail.startsWith("`")) {
    const closingBacktick = tail.indexOf("`", 1);
    if (closingBacktick >= 0) end = closingBacktick;
  } else {
    const sentenceEnd = tail.indexOf(". ");
    const newline = tail.indexOf("\n");
    const backtick = tail.indexOf("`");
    for (const candidate of [sentenceEnd, newline, backtick]) {
      if (candidate >= 0 && candidate < end) end = candidate;
    }
  }
  let model = tail.slice(0, end).trim();
  model = trimTrailingSeparators(trimWrappingChar(model, "`"), ".").trim();
  if (!model || model.toLowerCase() === "none") return null;
  return model;
}

function sessionIdFromTranscript(filePath: string, brainRoot: string): string {
  const parts = relative(brainRoot, filePath).split(sep);
  return parts[0] || basename(filePath, ".jsonl");
}

interface CachedAgyEntry {
  stepIndex?: number;
  sessionId: string;
  model: string;
  project: string;
  timestampMs: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
  durationMs?: number;
  ttftMs?: number;
  timingEstimated?: boolean;
}

interface CachedAgyEvent {
  sessionId: string;
  project: string;
  timestampMs: number;
  role: "user" | "assistant";
}

interface CachedAgyFileData {
  entries: CachedAgyEntry[];
  sessionEvents: CachedAgyEvent[];
}

const SKIP_TRANSCRIPT_SUBDIRS = new Set([
  "steps",
  "tasks",
  "scratch",
  "browser_sandbox",
  "artifacts",
]);

function findTranscriptFilesInSessionDir(sessionDir: string): string[] {
  const canonical = join(
    sessionDir,
    ".system_generated",
    "logs",
    TRANSCRIPT_FILENAME,
  );
  if (existsSync(canonical)) {
    return [canonical];
  }
  const results: string[] = [];
  const walk = (dir: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_TRANSCRIPT_SUBDIRS.has(entry.name)) {
          walk(join(dir, entry.name));
        }
      } else if (entry.name === TRANSCRIPT_FILENAME) {
        results.push(join(dir, entry.name));
      }
    }
  };
  walk(sessionDir);
  return results;
}

function toNativeBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(trimmed)) {
      return null;
    }
    return Buffer.from(trimmed, "hex");
  }
  return null;
}

async function loadCompanionStepTimings(
  brainRoot: string,
  sessionId: string,
): Promise<Map<number, RequestTiming>> {
  const timings = new Map<number, RequestTiming>();
  const dbPath = join(dirname(brainRoot), "conversations", `${sessionId}.db`);
  if (!existsSync(dbPath)) {
    return timings;
  }

  try {
    await withSqliteReadonlySession(dbPath, (session) => {
      const genSql = session.nativeBlobs
        ? "SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL"
        : "SELECT idx, hex(data) AS data FROM gen_metadata WHERE data IS NOT NULL";
      const stepSql = session.nativeBlobs
        ? "SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL"
        : "SELECT idx, hex(metadata) AS metadata FROM steps WHERE metadata IS NOT NULL";

      const genTimings = new Map<number, RequestTiming>();
      try {
        for (const row of session.query<{ idx?: unknown; data?: unknown }>(
          genSql,
        )) {
          const idx = Number(row.idx);
          if (!Number.isSafeInteger(idx) || idx < 0) continue;
          const timing = extractAntigravityGeneratorTiming(
            toNativeBytes(row.data),
          );
          if (timing.durationMs !== undefined) {
            genTimings.set(idx, timing);
          }
        }
      } catch {
        // Ignore missing gen_metadata table.
      }

      try {
        for (const row of session.query<{ idx?: unknown; metadata?: unknown }>(
          stepSql,
        )) {
          const idx = Number(row.idx);
          if (!Number.isSafeInteger(idx) || idx < 0) continue;
          const bytes = toNativeBytes(row.metadata);
          if (!bytes) continue;
          try {
            const fields = decodeProtobuf(bytes);
            const span = extractAntigravityStepTimestamps(fields);
            const stepTiming = computeAntigravityStepTiming(
              span.beganMs,
              span.firstMs,
              span.endedMs,
            );
            if (stepTiming.durationMs !== undefined) {
              timings.set(idx, stepTiming);
              continue;
            }
            const genRef = getProtobufMessage(fields, 20);
            if (genRef) {
              const genIdx = Number(getProtobufVarint(genRef, 3) ?? 0n);
              const fallback = genTimings.get(genIdx);
              if (fallback?.durationMs !== undefined) {
                timings.set(idx, fallback);
              }
            }
          } catch {
            // Skip malformed step metadata.
          }
        }
      } catch {
        // Ignore missing steps table.
      }
    });
  } catch {
    // Companion DB timing lookup is best-effort.
  }

  return timings;
}

function projectFromWorkspaceText(content: string): string | null {
  const match =
    /(?:Active Workspaces|Command Working Directory):\s*(?:\r?\n\s*-\s*)?([^\r\n]+)/i.exec(
      content,
    );
  const raw = match?.[1]?.trim();
  if (!raw) return null;
  return pathLeaf(raw) || null;
}

function parseAgyTranscriptFile(
  filePath: string,
  sessionId: string,
): {
  entries: CachedAgyEntry[];
  sessionEvents: CachedAgyEvent[];
  partial: boolean;
  incomplete: boolean;
} {
  const content = readFileSafe(filePath);
  if (content === null) {
    return {
      entries: [],
      sessionEvents: [],
      partial: false,
      incomplete: existsSync(filePath),
    };
  }

  let partial = false;
  const latestByStep = new Map<number, AgyRecord>();
  let start = 0;
  const contentLength = content.length;
  while (start <= contentLength) {
    const newlineIndex = content.indexOf("\n", start);
    const end = newlineIndex === -1 ? contentLength : newlineIndex;
    const line = content.slice(start, end);
    start = newlineIndex === -1 ? contentLength + 1 : newlineIndex + 1;

    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      partial = true;
      continue;
    }
    const record = asRecord(parsed) as AgyRecord | null;
    if (!record) {
      partial = true;
      continue;
    }
    const step = record.step_index;
    if (typeof step !== "number" || !Number.isSafeInteger(step) || step < 0) {
      if (record.type === "PLANNER_RESPONSE" && record.status === "DONE") {
        partial = true;
      }
      continue;
    }
    // The exporter rewrites a step as it progresses. Only the last row for
    // a step is authoritative, including its final DONE status/counters.
    latestByStep.set(step, record);
  }

  const ordered = Array.from(latestByStep.entries()).sort(
    ([left], [right]) => left - right,
  );
  const entries: CachedAgyEntry[] = [];
  const sessionEvents: CachedAgyEvent[] = [];
  let currentModel: string | null = null;
  let project = "unknown";

  for (const [stepIndex, record] of ordered) {
    if (record.type === "USER_INPUT") {
      const cwd = getString(record.cwd);
      if (cwd) project = pathLeaf(cwd) || project;
      const textContent = getString(record.content);
      if (project === "unknown" && textContent) {
        const wsProject = projectFromWorkspaceText(textContent);
        if (wsProject) project = wsProject;
      }
      const selected = textContent
        ? modelFromSettingsChange(textContent)
        : null;
      if (selected) currentModel = selected;
      const hasUserRequest = textContent
        ? textContent.includes("<USER_REQUEST>")
        : false;
      const timestamp = parseTimestamp(record.created_at);
      if (timestamp && (!selected || hasUserRequest)) {
        sessionEvents.push({
          sessionId,
          project,
          timestampMs: timestamp.getTime(),
          role: "user",
        });
      }
      continue;
    }
    if (record.type !== "PLANNER_RESPONSE" || record.status !== "DONE") {
      continue;
    }

    const inputTokens = tokenCount(record.input_tokens);
    // agy's output count already includes thinking; reasoning stays 0.
    const outputTokens = tokenCount(record.output_tokens);
    const cachedTokens = tokenCount(record.cache_read_tokens);
    const cacheCreationTokens = tokenCount(record.cache_write_tokens);
    const timestamp = parseTimestamp(record.created_at);
    if (!timestamp) {
      const invalidOrNonzero =
        Number.isNaN(inputTokens) ||
        Number.isNaN(outputTokens) ||
        Number.isNaN(cachedTokens) ||
        Number.isNaN(cacheCreationTokens) ||
        inputTokens + outputTokens + cachedTokens + cacheCreationTokens > 0;
      if (invalidOrNonzero) partial = true;
      continue;
    }
    sessionEvents.push({
      sessionId,
      project,
      timestampMs: timestamp.getTime(),
      role: "assistant",
    });
    const explicitModel = getString(record.model);
    const model = normalizeAgyModel(
      explicitModel && explicitModel.toLowerCase() !== "unknown"
        ? explicitModel
        : (currentModel ?? "unknown"),
    );
    const entry: TokenUsageEntry = {
      sessionId,
      source: TOOL_ID,
      model,
      project,
      timestamp,
      inputTokens,
      outputTokens,
      reasoningTokens: 0,
      cachedTokens,
      cacheCreationTokens,
    };
    if (hasInvalidTokenCounts(entry)) {
      partial = true;
      continue;
    }
    if (
      entry.inputTokens +
        entry.outputTokens +
        entry.cachedTokens +
        (entry.cacheCreationTokens ?? 0) ===
      0
    ) {
      continue;
    }
    entries.push({
      stepIndex,
      sessionId,
      model,
      project,
      timestampMs: timestamp.getTime(),
      inputTokens,
      outputTokens,
      cachedTokens,
      cacheCreationTokens,
    });
  }

  return { entries, sessionEvents, partial, incomplete: false };
}

interface SourceFile {
  filePath: string;
  brainRoot: string;
  sessionId: string;
}

export class AgyParser implements IParser {
  readonly tool: ToolDefinition;
  private readonly options: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    brainRoots?: string[];
  };

  constructor(
    options: {
      homeDir?: string;
      env?: NodeJS.ProcessEnv;
      brainRoots?: string[];
    } = {},
  ) {
    this.options = options;
    this.tool = {
      id: TOOL_ID,
      name: TOOL_NAME,
      dataDir:
        options.brainRoots?.[0] ??
        join(
          options.homeDir ?? homedir(),
          ".gemini",
          "antigravity-cli",
          "brain",
        ),
    };
  }

  private get brainRoots(): string[] {
    return this.options.brainRoots
      ? uniqueRoots(this.options.brainRoots)
      : getAgyBrainRoots(
          this.options.env ?? process.env,
          this.options.homeDir ?? homedir(),
        );
  }

  private get desktopBrainRootKey(): string {
    return canonicalPathKey(
      join(
        this.options.homeDir ?? homedir(),
        ".gemini",
        "antigravity",
        "brain",
      ),
    );
  }

  // Antigravity Desktop owns ~/.gemini/antigravity/conversations/<id>.db via
  // the `antigravity` parser. Listing the `.db` files once per brain root lets
  // us skip Desktop-owned conversations without repeated `existsSync` calls.
  private listDesktopConversationDbIds(
    desktopConversationsDir: string,
  ): Set<string> | null {
    try {
      const ids = new Set<string>();
      const caseInsensitive = process.platform === "win32";
      for (const name of readdirSync(desktopConversationsDir)) {
        if (name.endsWith(".db")) {
          const id = name.slice(0, -3);
          ids.add(caseInsensitive ? id.toLowerCase() : id);
        }
      }
      return ids;
    } catch {
      return null;
    }
  }

  private hasDesktopConversationDb(
    desktopDbIds: Set<string> | null,
    desktopConversationsDir: string | null,
    sessionId: string,
  ): boolean {
    if (!desktopConversationsDir) return false;
    if (desktopDbIds !== null) {
      return desktopDbIds.has(
        process.platform === "win32" ? sessionId.toLowerCase() : sessionId,
      );
    }
    return existsSync(join(desktopConversationsDir, `${sessionId}.db`));
  }

  isInstalled(): boolean {
    const desktopKey = this.desktopBrainRootKey;
    const existingDesktopRoots: string[] = [];
    for (const root of this.brainRoots) {
      if (!existsSync(root)) continue;
      if (canonicalPathKey(root) === desktopKey) {
        existingDesktopRoots.push(root);
        continue;
      }
      return true;
    }
    for (const brainRoot of existingDesktopRoots) {
      const desktopConversationsDir = join(dirname(brainRoot), "conversations");
      const desktopDbIds = this.listDesktopConversationDbIds(
        desktopConversationsDir,
      );
      let topEntries: import("node:fs").Dirent[];
      try {
        topEntries = readdirSync(brainRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of topEntries) {
        const fullPath = join(brainRoot, entry.name);
        if (entry.isDirectory()) {
          if (
            this.hasDesktopConversationDb(
              desktopDbIds,
              desktopConversationsDir,
              entry.name,
            )
          ) {
            continue;
          }
          for (const filePath of findTranscriptFilesInSessionDir(fullPath)) {
            const sessionId = sessionIdFromTranscript(filePath, brainRoot);
            if (
              !this.hasDesktopConversationDb(
                desktopDbIds,
                desktopConversationsDir,
                sessionId,
              )
            ) {
              return true;
            }
          }
        } else if (entry.name === TRANSCRIPT_FILENAME) {
          const sessionId = sessionIdFromTranscript(fullPath, brainRoot);
          if (
            !this.hasDesktopConversationDb(
              desktopDbIds,
              desktopConversationsDir,
              sessionId,
            )
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  private sourceFiles(): SourceFile[] {
    const files: SourceFile[] = [];
    const seenSessions = new Set<string>();
    const desktopKey = this.desktopBrainRootKey;

    for (const brainRoot of this.brainRoots) {
      if (!existsSync(brainRoot)) continue;
      const isDesktopRoot = canonicalPathKey(brainRoot) === desktopKey;
      const desktopConversationsDir = isDesktopRoot
        ? join(dirname(brainRoot), "conversations")
        : null;
      const desktopDbIds = desktopConversationsDir
        ? this.listDesktopConversationDbIds(desktopConversationsDir)
        : null;

      let topEntries: import("node:fs").Dirent[];
      try {
        topEntries = readdirSync(brainRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      const transcripts: string[] = [];
      for (const entry of topEntries) {
        const fullPath = join(brainRoot, entry.name);
        if (entry.isDirectory()) {
          // Skip Desktop-owned conversation subtrees before descending into
          // artifacts, logs, scratch or browser_sandbox directories.
          if (
            this.hasDesktopConversationDb(
              desktopDbIds,
              desktopConversationsDir,
              entry.name,
            )
          ) {
            continue;
          }
          transcripts.push(...findTranscriptFilesInSessionDir(fullPath));
        } else if (entry.name === TRANSCRIPT_FILENAME) {
          transcripts.push(fullPath);
        }
      }

      transcripts.sort();
      for (const filePath of transcripts) {
        const sessionId = sessionIdFromTranscript(filePath, brainRoot);
        if (
          this.hasDesktopConversationDb(
            desktopDbIds,
            desktopConversationsDir,
            sessionId,
          )
        ) {
          continue;
        }
        // The same conversation can be visible through more than one profile.
        // Root order is the precedence order, matching agy's own session list.
        if (seenSessions.has(sessionId)) continue;
        seenSessions.add(sessionId);
        files.push({ filePath, brainRoot, sessionId });
      }
    }
    return files;
  }

  listCacheInputs(): ParseCacheInputs {
    const sources = this.sourceFiles();
    const files: string[] = [];
    const sqliteDbs = new Set<string>();
    const checkedChannels = new Set<string>();

    for (const { filePath, brainRoot, sessionId } of sources) {
      files.push(filePath);
      const channelDir = dirname(brainRoot);
      if (!checkedChannels.has(channelDir)) {
        checkedChannels.add(channelDir);
        const summariesDb = join(channelDir, "conversation_summaries.db");
        if (existsSync(summariesDb)) {
          sqliteDbs.add(summariesDb);
        }
      }
      const companionDb = join(channelDir, "conversations", `${sessionId}.db`);
      if (existsSync(companionDb)) {
        sqliteDbs.add(companionDb);
      }
    }

    return {
      files,
      sqliteDbs: Array.from(sqliteDbs).sort(),
    };
  }

  async parse(): Promise<ParseResult> {
    return this.runParse();
  }

  async parseWithFileCache(fileCache: FileParseCache): Promise<ParseResult> {
    return this.runParse(fileCache);
  }

  private async runParse(fileCache?: FileParseCache): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    const activeCacheKeys = fileCache ? new Set<string>() : null;
    const summariesByChannel = new Map<
      string,
      Map<string, AntigravityConversationSummary>
    >();
    let partial = false;
    let incomplete = false;

    const getSummaries = async (brainRoot: string) => {
      const channelDir = dirname(brainRoot);
      const existing = summariesByChannel.get(channelDir);
      if (existing) return existing;
      const loaded = await loadAntigravitySummaries(channelDir);
      summariesByChannel.set(channelDir, loaded);
      return loaded;
    };

    for (const { filePath, brainRoot, sessionId } of this.sourceFiles()) {
      const summaries = await getSummaries(brainRoot);
      const summaryProject = resolveSummaryProject(sessionId, summaries);
      let cached: CachedAgyFileData | undefined;
      let fingerprint: string | null = null;
      const cacheKey = `${filePath}\u0000${sessionId}`;
      const companionDbPath = join(
        dirname(brainRoot),
        "conversations",
        `${sessionId}.db`,
      );

      if (fileCache) {
        activeCacheKeys?.add(cacheKey);
        const transcriptFp = computeFileFingerprint(filePath);
        if (transcriptFp !== null) {
          if (existsSync(companionDbPath)) {
            const companionFp = computeWalDbFingerprint(companionDbPath);
            fingerprint =
              companionFp !== null
                ? `${transcriptFp}\u0000${companionFp}`
                : null;
          } else {
            fingerprint = `${transcriptFp}\u0000none`;
          }
        }
        cached = fileCache.get<CachedAgyFileData>(cacheKey, fingerprint);
      }

      if (cached) {
        for (const item of cached.entries) {
          const project =
            item.project === "unknown" && summaryProject
              ? summaryProject
              : item.project;
          entries.push({
            sessionId: item.sessionId,
            source: TOOL_ID,
            model: item.model,
            project,
            timestamp: new Date(item.timestampMs),
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            reasoningTokens: 0,
            cachedTokens: item.cachedTokens,
            cacheCreationTokens: item.cacheCreationTokens,
            ...(item.durationMs !== undefined
              ? { durationMs: item.durationMs }
              : {}),
            ...(item.ttftMs !== undefined ? { ttftMs: item.ttftMs } : {}),
            ...(item.timingEstimated ? { timingEstimated: true } : {}),
          });
        }
        for (const event of cached.sessionEvents) {
          const project =
            event.project === "unknown" && summaryProject
              ? summaryProject
              : event.project;
          sessionEvents.push({
            sessionId: event.sessionId,
            source: TOOL_ID,
            project,
            timestamp: new Date(event.timestampMs),
            role: event.role,
          });
        }
        continue;
      }

      const parsed = parseAgyTranscriptFile(filePath, sessionId);
      if (parsed.incomplete) incomplete = true;
      if (parsed.partial) partial = true;

      if (parsed.entries.length > 0) {
        const stepTimings = await loadCompanionStepTimings(
          brainRoot,
          sessionId,
        );
        if (stepTimings.size > 0) {
          for (const item of parsed.entries) {
            if (item.stepIndex === undefined) continue;
            const timing = stepTimings.get(item.stepIndex);
            if (timing?.durationMs !== undefined) {
              item.durationMs = timing.durationMs;
            }
            if (timing?.ttftMs !== undefined) {
              item.ttftMs = timing.ttftMs;
            }
            if (timing?.timingEstimated) {
              item.timingEstimated = true;
            }
          }
        }
      }

      if (fileCache && !parsed.incomplete && !parsed.partial) {
        fileCache.set<CachedAgyFileData>(cacheKey, fingerprint, {
          entries: parsed.entries,
          sessionEvents: parsed.sessionEvents,
        });
      }

      for (const item of parsed.entries) {
        const project =
          item.project === "unknown" && summaryProject
            ? summaryProject
            : item.project;
        entries.push({
          sessionId: item.sessionId,
          source: TOOL_ID,
          model: item.model,
          project,
          timestamp: new Date(item.timestampMs),
          inputTokens: item.inputTokens,
          outputTokens: item.outputTokens,
          reasoningTokens: 0,
          cachedTokens: item.cachedTokens,
          cacheCreationTokens: item.cacheCreationTokens,
          ...(item.durationMs !== undefined
            ? { durationMs: item.durationMs }
            : {}),
          ...(item.ttftMs !== undefined ? { ttftMs: item.ttftMs } : {}),
          ...(item.timingEstimated ? { timingEstimated: true } : {}),
        });
      }
      for (const event of parsed.sessionEvents) {
        const project =
          event.project === "unknown" && summaryProject
            ? summaryProject
            : event.project;
        sessionEvents.push({
          sessionId: event.sessionId,
          source: TOOL_ID,
          project,
          timestamp: new Date(event.timestampMs),
          role: event.role,
        });
      }
    }

    if (fileCache && activeCacheKeys) {
      fileCache.prune(activeCacheKeys);
    }

    const result: ParseResult = {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(sessionEvents, entries),
    };
    if (partial) result.partial = true;
    if (incomplete) result.incomplete = true;
    return result;
  }
}

registerParser(new AgyParser());
