import { existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import { hasInvalidTokenCounts } from "../domain/token-usage";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { findJsonlFiles, readFileSafe } from "../infrastructure/fs/utils";
import { registerParser } from "./registry";
import type { IParser, ToolDefinition } from "./types";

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
  if (typeof value !== "string" && typeof value !== "number") return null;
  const normalized =
    typeof value === "number" && value < 1e12 ? value * 1000 : value;
  const timestamp = new Date(normalized);
  return Number.isNaN(timestamp.getTime()) ? null : timestamp;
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
  return isAbsolute(expanded) ? expanded : null;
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

function uniqueRoots(roots: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const root of roots) {
    let key = root;
    try {
      key = realpathSync(root);
    } catch {
      // Missing roots still need to be represented for isInstalled().
    }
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
    for (const entry of readdirSync(profiles, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      roots.push(join(profiles, entry.name, "antigravity-cli", "brain"));
    }
  } catch {
    // No private profiles.
  }

  const customT3Home = t3CodeHome(env, home);
  roots.push(...t3BrainRoots(customT3Home ?? join(home, ".t3")));
  return uniqueRoots(roots);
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

/** agy records model changes as a USER_INPUT settings notice. */
export function modelFromSettingsChange(content: string): string | null {
  const start = content.indexOf("Model Selection");
  if (start < 0) return null;
  const rest = content.slice(start);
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
  model = model
    .replace(/^`+|`+$/g, "")
    .replace(/[.]+$/, "")
    .trim();
  if (!model || model.toLowerCase() === "none") return null;
  return model;
}

function sessionIdFromTranscript(filePath: string, brainRoot: string): string {
  const parts = relative(brainRoot, filePath).split(sep);
  return parts[0] || basename(filePath, ".jsonl");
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
        this.brainRoots[0] ??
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

  isInstalled(): boolean {
    return this.brainRoots.some((root) => existsSync(root));
  }

  private sourceFiles(): SourceFile[] {
    const files: SourceFile[] = [];
    const seenSessions = new Set<string>();
    for (const brainRoot of this.brainRoots) {
      const transcripts = findJsonlFiles(brainRoot)
        .filter((filePath) => basename(filePath) === TRANSCRIPT_FILENAME)
        .sort();
      for (const filePath of transcripts) {
        const sessionId = sessionIdFromTranscript(filePath, brainRoot);
        // The same conversation can be visible through more than one profile.
        // Root order is the precedence order, matching agy's own session list.
        if (seenSessions.has(sessionId)) continue;
        seenSessions.add(sessionId);
        files.push({ filePath, brainRoot, sessionId });
      }
    }
    return files;
  }

  listSourceFiles(): string[] {
    return this.sourceFiles().map((file) => file.filePath);
  }

  async parse(): Promise<ParseResult> {
    const entries: TokenUsageEntry[] = [];
    const sessionEvents: SessionEvent[] = [];
    let partial = false;
    let incomplete = false;

    for (const { filePath, sessionId } of this.sourceFiles()) {
      const content = readFileSafe(filePath);
      if (content === null) {
        if (existsSync(filePath)) incomplete = true;
        continue;
      }

      const latestByStep = new Map<number, AgyRecord>();
      for (const line of content.split("\n")) {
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
        if (
          typeof step !== "number" ||
          !Number.isSafeInteger(step) ||
          step < 0
        ) {
          continue;
        }
        // The exporter rewrites a step as it progresses. Only the last row for
        // a step is authoritative, including its final DONE status/counters.
        latestByStep.set(step, record);
      }

      const ordered = Array.from(latestByStep.entries()).sort(
        ([left], [right]) => left - right,
      );
      let currentModel: string | null = null;
      let project = "unknown";

      for (const [, record] of ordered) {
        if (record.type === "USER_INPUT") {
          const cwd = getString(record.cwd);
          if (cwd) project = basename(cwd.replace(/[\\/]+$/, "")) || project;
          const content = getString(record.content);
          const selected = content ? modelFromSettingsChange(content) : null;
          if (selected) currentModel = selected;
          const timestamp = parseTimestamp(record.created_at);
          if (timestamp && !selected) {
            sessionEvents.push({
              sessionId,
              source: TOOL_ID,
              project,
              timestamp,
              role: "user",
            });
          }
          continue;
        }
        if (record.type !== "PLANNER_RESPONSE" || record.status !== "DONE") {
          continue;
        }

        const timestamp = parseTimestamp(record.created_at);
        if (!timestamp) continue;
        sessionEvents.push({
          sessionId,
          source: TOOL_ID,
          project,
          timestamp,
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
          inputTokens: tokenCount(record.input_tokens),
          // agy's output count already includes thinking; reasoning stays 0.
          outputTokens: tokenCount(record.output_tokens),
          reasoningTokens: 0,
          cachedTokens: tokenCount(record.cache_read_tokens),
          cacheCreationTokens: tokenCount(record.cache_write_tokens),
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
        entries.push(entry);
      }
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
