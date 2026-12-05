import { existsSync } from "node:fs";
import { join } from "node:path";
import { trimTrailingSeparators } from "../../infrastructure/fs/utils";
import { withSqliteReadonlySession } from "../../infrastructure/sqlite";
import {
  decodeProtobuf,
  getProtobufMessage,
  getProtobufVarint,
  type ProtobufField,
} from "./protobuf";

export const MIN_PLAUSIBLE_DURATION_MS = 100;
export const MAX_PLAUSIBLE_DURATION_MS = 60 * 60 * 1000;

export interface RequestTiming {
  durationMs?: number;
  ttftMs?: number;
  timingEstimated?: boolean;
}

export interface AntigravityConversationSummary {
  project?: string;
  parentId?: string;
}

/**
 * Clamp and validate estimated/measured duration & TTFT values.
 */
export function normalizeTiming(
  durationMs: number | null | undefined,
  ttftMs: number | null | undefined,
  timingEstimated = false,
): RequestTiming {
  if (
    typeof durationMs !== "number" ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    durationMs > MAX_PLAUSIBLE_DURATION_MS
  ) {
    return {};
  }
  if (timingEstimated && durationMs < MIN_PLAUSIBLE_DURATION_MS) {
    return {};
  }
  const roundedDuration = Math.round(durationMs);
  let roundedTtft: number | undefined;
  if (
    typeof ttftMs === "number" &&
    Number.isFinite(ttftMs) &&
    ttftMs >= 0 &&
    ttftMs <= roundedDuration
  ) {
    roundedTtft = Math.round(ttftMs);
  }
  return {
    durationMs: roundedDuration,
    ...(roundedTtft !== undefined ? { ttftMs: roundedTtft } : {}),
    ...(timingEstimated ? { timingEstimated: true } : {}),
  };
}

/**
 * Extract the leaf project folder name from a `file://` workspace URI or path.
 * Handles Windows URIs like `file:///e%3A/github/TokenArena` and UNC paths.
 */
export function projectFromWorkspaceUri(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;

  let pathText = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "file:" || !parsed.pathname) return null;
      pathText = decodeURIComponent(parsed.pathname);
      if (parsed.hostname && parsed.hostname !== "localhost") {
        pathText = `${parsed.hostname}/${pathText}`;
      }
    } catch {
      return null;
    }
  }

  // Strip leading slash before Windows drive letter (`/e:/github/foo`) or extended prefix `\\?\`
  pathText = pathText.replace(/^\\\\\?\\/, "").replace(/^\/([A-Za-z]:)/, "$1");
  const normalized = trimTrailingSeparators(pathText.replace(/\\/g, "/"));
  const segments = normalized.split("/").filter(Boolean);
  const leaf = segments.at(-1);
  if (!leaf || /^[A-Za-z]:$/.test(leaf)) {
    return null;
  }
  return leaf;
}

/**
 * Extract first local project name from `workspace_uris` JSON array column.
 */
export function projectFromWorkspaceUrisJson(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      if (typeof item !== "string") continue;
      const project = projectFromWorkspaceUri(item);
      if (project) return project;
    }
  } catch {
    // Ignore malformed workspace_uris JSON.
  }
  return null;
}

interface SummaryRow {
  conversationId?: unknown;
  workspaceUris?: unknown;
  parentConversationId?: unknown;
}

/**
 * Read `conversation_summaries.db` located inside an Antigravity data dir
 * (e.g. `~/.gemini/antigravity` or `~/.gemini/antigravity-cli`).
 * Returns an empty map if the file does not exist or cannot be queried.
 */
export async function loadAntigravitySummaries(
  channelDir: string,
): Promise<Map<string, AntigravityConversationSummary>> {
  const summaries = new Map<string, AntigravityConversationSummary>();
  const dbPath = join(channelDir, "conversation_summaries.db");
  if (!existsSync(dbPath)) {
    return summaries;
  }

  try {
    await withSqliteReadonlySession(dbPath, (session) => {
      const queries = [
        "SELECT conversation_id AS conversationId, workspace_uris AS workspaceUris, parent_conversation_id AS parentConversationId FROM conversation_summaries",
        "SELECT conversation_id AS conversationId, workspace_uris AS workspaceUris, '' AS parentConversationId FROM conversation_summaries",
      ];
      let rows: SummaryRow[] = [];
      for (const sql of queries) {
        try {
          rows = session.query<SummaryRow>(sql);
          break;
        } catch {
          // Try legacy schema without parent_conversation_id.
        }
      }
      for (const row of rows) {
        const id =
          typeof row.conversationId === "string"
            ? row.conversationId.trim()
            : "";
        if (!id) continue;
        const project =
          projectFromWorkspaceUrisJson(row.workspaceUris) ?? undefined;
        const parentId =
          typeof row.parentConversationId === "string" &&
          row.parentConversationId.trim() &&
          row.parentConversationId.trim() !== id
            ? row.parentConversationId.trim()
            : undefined;
        if (project || parentId) {
          summaries.set(id, { project, parentId });
        }
      }
    });
  } catch {
    // Best-effort metadata lookup; never fail usage parsing if summaries DB is busy/corrupt.
  }

  return summaries;
}

/**
 * Resolve a conversation's project by checking itself first, then walking parent links.
 */
export function resolveSummaryProject(
  conversationId: string,
  summaries: ReadonlyMap<string, AntigravityConversationSummary>,
  fallbackParentId?: string,
): string | null {
  const visited = new Set<string>();
  let current: string | undefined = conversationId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const info = summaries.get(current);
    if (info?.project) return info.project;
    current =
      info?.parentId ??
      (current === conversationId ? fallbackParentId : undefined);
  }
  return null;
}

/** Decode a `google.protobuf.Timestamp` message (field 1 = seconds, field 2 = nanos) to ms. */
export function decodeProtobufTimestampMs(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): number | null {
  const ts = getProtobufMessage(fields, fieldNumber);
  if (!ts) return null;
  const maybeSeconds = getProtobufVarint(ts, 1);
  const maybeNanos = getProtobufVarint(ts, 2);
  if (maybeSeconds === undefined && maybeNanos === undefined) return null;

  const rawSeconds = maybeSeconds ?? 0n;
  const nanos = maybeNanos ?? 0n;
  if (nanos < 0n || nanos > 999_999_999n) return null;

  const signBit = 1n << 63n;
  const seconds = rawSeconds >= signBit ? rawSeconds - (1n << 64n) : rawSeconds;
  const millis = seconds * 1000n + nanos / 1_000_000n;
  if (millis < -8_640_000_000_000_000n || millis > 8_640_000_000_000_000n) {
    return null;
  }
  return Number(millis);
}

/** Decode a `google.protobuf.Duration` message (field 1 = seconds, field 2 = nanos) to ms. */
export function decodeProtobufDurationMs(
  fields: readonly ProtobufField[],
  fieldNumber: number,
): number | null {
  const dur = getProtobufMessage(fields, fieldNumber);
  if (!dur) return null;
  const maybeSeconds = getProtobufVarint(dur, 1);
  const maybeNanos = getProtobufVarint(dur, 2);
  if (maybeSeconds === undefined && maybeNanos === undefined) return null;

  const rawSeconds = maybeSeconds ?? 0n;
  const rawNanos = maybeNanos ?? 0n;
  const signBit = 1n << 63n;
  const seconds = rawSeconds >= signBit ? rawSeconds - (1n << 64n) : rawSeconds;
  const nanos = rawNanos >= signBit ? rawNanos - (1n << 64n) : rawNanos;
  if (seconds < 0n || nanos < 0n || nanos > 999_999_999n) return null;

  const millis = seconds * 1000n + nanos / 1_000_000n;
  if (millis < 0n || millis > BigInt(MAX_PLAUSIBLE_DURATION_MS)) return null;
  return Number(millis);
}

/**
 * Extract step start / first-viewable / finished-generating timestamps from
 * `CortexStepMetadata` protobuf fields (1 = created_at, 6 = viewable_at, 7 = finished_generating_at).
 */
export function extractAntigravityStepTimestamps(
  fields: readonly ProtobufField[],
): { beganMs: number | null; firstMs: number | null; endedMs: number | null } {
  let beganMs: number | null = null;
  let firstMs: number | null = null;
  let endedMs: number | null = null;
  try {
    beganMs = decodeProtobufTimestampMs(fields, 1);
  } catch {
    // Ignore malformed optional timestamp.
  }
  try {
    firstMs = decodeProtobufTimestampMs(fields, 6);
  } catch {
    // Ignore malformed optional timestamp.
  }
  try {
    endedMs = decodeProtobufTimestampMs(fields, 7);
  } catch {
    // Ignore malformed optional timestamp.
  }
  return { beganMs, firstMs, endedMs };
}

/**
 * Extract timing from `gen_metadata.data` field 1:
 * field 11 = first-token Duration, field 12 = streaming Duration.
 * Marked `timingEstimated = true` because Antigravity's `outputTokens` includes
 * thinking tokens generated during `firstTokenMs`, so throughput must be
 * computed over the full generation duration rather than `streamingMs` alone.
 */
export function extractAntigravityGeneratorTiming(
  bytes: Uint8Array | null,
): RequestTiming {
  if (!bytes) return {};
  try {
    const response = getProtobufMessage(decodeProtobuf(bytes), 1);
    if (!response) return {};
    const firstTokenMs = decodeProtobufDurationMs(response, 11);
    const streamingMs = decodeProtobufDurationMs(response, 12);
    if (firstTokenMs === null || streamingMs === null) return {};
    return normalizeTiming(firstTokenMs + streamingMs, firstTokenMs, true);
  } catch {
    return {};
  }
}

/** Compute step timing from began/first/ended session-log timestamps. */
export function computeAntigravityStepTiming(
  beganMs: number | null,
  firstMs: number | null,
  endedMs: number | null,
): RequestTiming {
  if (beganMs === null || endedMs === null || endedMs < beganMs) {
    return {};
  }
  const durationMs = Math.max(1, endedMs - beganMs);
  const ttftMs =
    firstMs !== null && firstMs >= beganMs && firstMs <= endedMs
      ? Math.max(0, firstMs - beganMs)
      : undefined;
  return normalizeTiming(durationMs, ttftMs, true);
}
