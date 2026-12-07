import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { aggregateToBuckets } from "../domain/aggregator";
import { extractSessions } from "../domain/session-extractor";
import type {
  ParseResult,
  SessionEvent,
  TokenUsageEntry,
} from "../domain/types";
import { registerParser } from "./registry";
import {
  extractProjectLeaf,
  safeTimestamp,
  safeTokenCount,
  stripUtf8Bom,
} from "./shared/parsing-utils";
import type { IParser, ToolDefinition } from "./types";

const EXTENSION_ID = "rooveterinaryinc.roo-cline";

const HOSTS = [
  "Code",
  "Cursor",
  "Windsurf",
  "VSCodium",
  "Code - Insiders",
  "Trae",
  "Trae CN",
];

function getHostRoots(): string[] {
  const out: string[] = [];
  let roots: string[];
  if (process.platform === "darwin") {
    roots = [join(homedir(), "Library", "Application Support")];
  } else if (process.platform === "win32") {
    roots = [
      process.env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming"),
    ];
  } else {
    roots = [process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config")];
  }
  for (const root of roots) {
    for (const h of HOSTS) {
      out.push(join(root, h));
    }
  }
  return out;
}

function findExtensionDirs(): string[] {
  const dirs: string[] = [];
  const seenRealPaths = new Set<string>();
  for (const root of getHostRoots()) {
    const ext = join(root, "User", "globalStorage", EXTENSION_ID);
    try {
      if (!statSync(ext).isDirectory()) continue;
    } catch {
      // not installed in this host; skip
      continue;
    }
    let canonical = ext;
    try {
      canonical = realpathSync(ext);
    } catch {
      // Keep original path if realpath fails (e.g., virtual/mocked fs).
    }
    if (seenRealPaths.has(canonical)) continue;
    seenRealPaths.add(canonical);
    dirs.push(ext);
  }
  return dirs;
}

type JsonReadResult<T> =
  | { status: "ok"; data: T; rawLength: number }
  | { status: "missing" }
  | { status: "corrupt" };

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("ENOENT") || message.includes("ENOTDIR");
}

function readJsonFile<T>(path: string): JsonReadResult<T> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    return isMissingFsError(error)
      ? { status: "missing" }
      : { status: "corrupt" };
  }
  try {
    return {
      status: "ok",
      data: JSON.parse(stripUtf8Bom(raw)) as T,
      rawLength: raw.length,
    };
  } catch {
    return { status: "corrupt" };
  }
}

function isSafeTaskId(taskId: string): boolean {
  return (
    taskId.length > 0 &&
    taskId !== "." &&
    taskId !== ".." &&
    !taskId.includes("/") &&
    !taskId.includes("\\") &&
    !taskId.includes("..")
  );
}

interface HistoryItem {
  id: string | number;
  workspace?: string;
  apiConfigName?: string;
}

interface UiMessage {
  type?: string;
  say?: string;
  ts?: unknown;
  text?: string;
  apiProtocol?: string;
}

interface TaskCandidate {
  taskId: string;
  project: string;
  fallbackModel: string;
  messages: UiMessage[];
  mtimeMs: number;
  size: number;
}

/**
 * The uncached part of one request's input.
 *
 * Roo writes `tokensIn: costResult.totalInputTokens`, which already holds the
 * cache writes and reads for both API protocols: the Anthropic path adds them
 * and OpenAI reports them inside the input. Adding them again roughly doubled
 * Roo usage. Messages that predate that change carry no `apiProtocol` and hold
 * the provider's raw input instead, as Cline's still do: Anthropic's excludes
 * both caches, OpenAI's includes the cache reads. Only Anthropic reports cache
 * writes, and its raw input is tiny next to a cache read, which tells the two
 * apart.
 */
export function uncachedInputTokens(input: {
  tokensIn: number;
  cacheWrites: number;
  cacheReads: number;
  apiProtocol?: string;
}) {
  if (input.apiProtocol === "anthropic" || input.apiProtocol === "openai") {
    return Math.max(0, input.tokensIn - input.cacheWrites - input.cacheReads);
  }

  if (input.cacheWrites > 0 || input.tokensIn < input.cacheReads) {
    return input.tokensIn;
  }

  return input.tokensIn - input.cacheReads;
}

function readHistoryItems(extDir: string): {
  items: HistoryItem[];
  partial: boolean;
} {
  const tasksDir = join(extDir, "tasks");
  let partial = false;

  const indexResult = readJsonFile<{ entries?: HistoryItem[] }>(
    join(tasksDir, "_index.json"),
  );
  if (indexResult.status === "corrupt") {
    partial = true;
  } else if (
    indexResult.status === "ok" &&
    Array.isArray(indexResult.data?.entries) &&
    indexResult.data.entries.length > 0
  ) {
    return { items: indexResult.data.entries, partial };
  }

  const items: HistoryItem[] = [];
  let names: import("node:fs").Dirent[];
  try {
    names = readdirSync(tasksDir, { withFileTypes: true });
  } catch (error) {
    if (!isMissingFsError(error)) {
      partial = true;
    }
    return { items, partial };
  }
  for (const entry of names) {
    if (
      !entry.isDirectory() ||
      entry.name.startsWith("_") ||
      entry.name.startsWith(".")
    )
      continue;
    const itemResult = readJsonFile<HistoryItem>(
      join(tasksDir, entry.name, "history_item.json"),
    );
    if (itemResult.status === "corrupt") {
      partial = true;
    } else if (
      itemResult.status === "ok" &&
      itemResult.data &&
      typeof itemResult.data === "object"
    ) {
      items.push(itemResult.data);
    }
  }
  return { items, partial };
}

function readFileStats(path: string): { mtimeMs: number; size: number } | null {
  try {
    const stat = statSync(path);
    const mtimeMs =
      typeof stat.mtimeMs === "number" && Number.isFinite(stat.mtimeMs)
        ? stat.mtimeMs
        : 0;
    const size =
      typeof stat.size === "number" && Number.isFinite(stat.size)
        ? stat.size
        : 0;
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

const TOOL: ToolDefinition = {
  id: "roo-code",
  name: "Roo Code",
  dataDir: getHostRoots()[0] ?? "",
};

class RooCodeParser implements IParser {
  readonly tool = TOOL;

  async parse(): Promise<ParseResult> {
    const extDirs = findExtensionDirs();
    if (extDirs.length === 0) return { buckets: [], sessions: [] };

    const entries: TokenUsageEntry[] = [];
    const events: SessionEvent[] = [];
    const tasksById = new Map<string, TaskCandidate>();
    let partial = false;

    for (const extDir of extDirs) {
      const historyResult = readHistoryItems(extDir);
      if (historyResult.partial) partial = true;
      const items = historyResult.items;
      if (!items.length) continue;

      for (const item of items) {
        if (!item || typeof item !== "object" || !item.id) continue;
        const taskId = String(item.id).trim();
        if (!isSafeTaskId(taskId)) continue;

        const project = extractProjectLeaf(item.workspace);
        const fallbackModel =
          (item.apiConfigName && String(item.apiConfigName).trim()) ||
          "roo-unknown";

        const uiPath = join(extDir, "tasks", taskId, "ui_messages.json");
        const messagesResult = readJsonFile<UiMessage[]>(uiPath);
        if (messagesResult.status === "corrupt") {
          partial = true;
          continue;
        }
        if (messagesResult.status === "missing") {
          continue;
        }
        if (!Array.isArray(messagesResult.data)) {
          partial = true;
          continue;
        }

        const stats = readFileStats(uiPath);
        const candidate: TaskCandidate = {
          taskId,
          project,
          fallbackModel,
          messages: messagesResult.data,
          mtimeMs: stats?.mtimeMs ?? 0,
          size: stats?.size || messagesResult.rawLength,
        };

        const existing = tasksById.get(taskId);
        if (
          !existing ||
          candidate.mtimeMs > existing.mtimeMs ||
          (candidate.mtimeMs === existing.mtimeMs &&
            candidate.size > existing.size)
        ) {
          tasksById.set(taskId, candidate);
        }
      }
    }

    for (const {
      taskId,
      project,
      fallbackModel,
      messages,
    } of tasksById.values()) {
      for (const msg of messages) {
        if (!msg || typeof msg !== "object") continue;
        const timestamp = safeTimestamp(msg.ts);
        if (!timestamp) continue;

        if (msg.type === "say" && msg.say === "api_req_started") {
          let info: {
            tokensIn?: unknown;
            tokensOut?: unknown;
            cacheWrites?: unknown;
            cacheReads?: unknown;
            model?: unknown;
          } | null = null;
          try {
            info = JSON.parse(msg.text ?? "");
          } catch {
            // skip
          }
          if (!info || typeof info !== "object") continue;

          const tokensIn = safeTokenCount(info.tokensIn);
          const outputTokens = safeTokenCount(info.tokensOut);
          const cacheWrites = safeTokenCount(info.cacheWrites);
          const cacheReads = safeTokenCount(info.cacheReads);
          const inputTokens = uncachedInputTokens({
            tokensIn,
            cacheWrites,
            cacheReads,
            apiProtocol: msg.apiProtocol,
          });
          if (inputTokens + outputTokens + cacheWrites + cacheReads === 0)
            continue;

          const model =
            (typeof info.model === "string" && info.model.trim()) ||
            fallbackModel;

          entries.push({
            sessionId: taskId,
            source: "roo-code",
            model,
            project,
            timestamp,
            inputTokens,
            outputTokens,
            reasoningTokens: 0,
            cachedTokens: cacheReads,
            cacheCreationTokens: cacheWrites,
          });
          events.push({
            sessionId: taskId,
            source: "roo-code",
            project,
            timestamp,
            role: "assistant",
          });
        } else if (
          msg.type === "ask" ||
          (msg.type === "say" && msg.say === "user_feedback")
        ) {
          events.push({
            sessionId: taskId,
            source: "roo-code",
            project,
            timestamp,
            role: "user",
          });
        }
      }
    }

    return {
      buckets: aggregateToBuckets(entries),
      sessions: extractSessions(events, entries),
      ...(partial ? { partial: true } : {}),
    };
  }

  isInstalled(): boolean {
    return findExtensionDirs().length > 0;
  }

  listSourceFiles(): string[] {
    const files: string[] = [];
    for (const extDir of findExtensionDirs()) {
      const tasksDir = join(extDir, "tasks");
      const indexPath = join(tasksDir, "_index.json");
      if (existsSync(indexPath)) files.push(indexPath);
      try {
        for (const entry of readdirSync(tasksDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const historyItemPath = join(
            tasksDir,
            entry.name,
            "history_item.json",
          );
          if (existsSync(historyItemPath)) files.push(historyItemPath);
          const uiPath = join(tasksDir, entry.name, "ui_messages.json");
          if (existsSync(uiPath)) files.push(uiPath);
        }
      } catch {
        // Tasks directory may not exist yet.
      }
    }
    return files;
  }
}

registerParser(new RooCodeParser());
