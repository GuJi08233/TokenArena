import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { hasInvalidTokenCounts } from "./token-usage";
import type {
  SessionEvent,
  SessionMetadata,
  SessionModelUsage,
  TokenUsageEntry,
} from "./types";

const MAX_SINGLE_RESPONSE_GAP_SECONDS = 600;
const MAX_CLUSTER_GAP_SECONDS = 300;

function toEntryTotalTokens(entry: TokenUsageEntry) {
  return (
    entry.inputTokens +
    entry.outputTokens +
    entry.reasoningTokens +
    entry.cachedTokens +
    (entry.cacheCreationTokens ?? 0)
  );
}

function buildSessionTimedDurationMs(entries: TokenUsageEntry[]) {
  const timedMsBySession = new Map<string, number>();

  for (const entry of entries) {
    if (!entry.sessionId) {
      continue;
    }

    if (hasInvalidTokenCounts(entry)) {
      continue;
    }

    if (
      !(entry.timestamp instanceof Date) ||
      !Number.isFinite(entry.timestamp.getTime())
    ) {
      continue;
    }

    if (
      typeof entry.durationMs === "number" &&
      Number.isFinite(entry.durationMs) &&
      entry.durationMs > 0
    ) {
      timedMsBySession.set(
        entry.sessionId,
        (timedMsBySession.get(entry.sessionId) ?? 0) + entry.durationMs,
      );
    }
  }

  return timedMsBySession;
}

function buildSessionUsage(entries: TokenUsageEntry[]) {
  const usageBySession = new Map<string, Map<string, SessionModelUsage>>();

  for (const entry of entries) {
    if (!entry.sessionId) {
      continue;
    }

    if (hasInvalidTokenCounts(entry)) {
      continue;
    }

    if (
      !(entry.timestamp instanceof Date) ||
      !Number.isFinite(entry.timestamp.getTime())
    ) {
      continue;
    }

    let byModel = usageBySession.get(entry.sessionId);
    if (!byModel) {
      byModel = new Map<string, SessionModelUsage>();
      usageBySession.set(entry.sessionId, byModel);
    }

    const existing = byModel.get(entry.model);
    if (existing) {
      existing.inputTokens += entry.inputTokens;
      existing.outputTokens += entry.outputTokens;
      existing.reasoningTokens += entry.reasoningTokens;
      existing.cachedTokens += entry.cachedTokens;
      existing.cacheCreationTokens =
        (existing.cacheCreationTokens ?? 0) + (entry.cacheCreationTokens ?? 0);
      existing.totalTokens += toEntryTotalTokens(entry);
      continue;
    }

    byModel.set(entry.model, {
      model: entry.model,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      reasoningTokens: entry.reasoningTokens,
      cachedTokens: entry.cachedTokens,
      cacheCreationTokens: entry.cacheCreationTokens ?? 0,
      totalTokens: toEntryTotalTokens(entry),
    });
  }

  return usageBySession;
}

/**
 * Extract session metadata from timing events.
 *
 * Turn = first AI response → last AI response before next user prompt.
 * activeSeconds = sum(generation durations), excluding queue/TTFT wait.
 * durationSeconds = wall clock from first to last message.
 */
export function extractSessions(
  events: SessionEvent[],
  entries: TokenUsageEntry[] = [],
): SessionMetadata[] {
  const groups = new Map<string, SessionEvent[]>();
  for (const e of events) {
    if (
      !(e.timestamp instanceof Date) ||
      !Number.isFinite(e.timestamp.getTime())
    ) {
      continue;
    }
    if (!groups.has(e.sessionId)) groups.set(e.sessionId, []);
    groups.get(e.sessionId)?.push(e);
  }

  const sessions: SessionMetadata[] = [];
  const host = hostname().replace(/\.local$/, "");
  const usageBySession = buildSessionUsage(entries);
  const timedDurationBySession = buildSessionTimedDurationMs(entries);

  for (const [sessionId, sessionEvents] of groups) {
    sessionEvents.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

    const first = sessionEvents[0];
    const last = sessionEvents[sessionEvents.length - 1];
    const durationSeconds = Math.round(
      (last.timestamp.getTime() - first.timestamp.getTime()) / 1000,
    );

    let activeSeconds = 0;
    let userPromptAt: Date | null = null;
    let turnStart: Date | null = null;
    let turnEnd: Date | null = null;
    let waitingForFirstResponse = false;
    let assistantCountInTurn = 0;

    const flushTurn = () => {
      if (turnStart !== null && turnEnd !== null && turnEnd > turnStart) {
        activeSeconds += Math.round(
          (turnEnd.getTime() - turnStart.getTime()) / 1000,
        );
      } else if (
        assistantCountInTurn === 1 &&
        userPromptAt !== null &&
        turnStart !== null &&
        turnStart > userPromptAt
      ) {
        const gap = Math.round(
          (turnStart.getTime() - userPromptAt.getTime()) / 1000,
        );
        if (gap > 0 && gap <= MAX_SINGLE_RESPONSE_GAP_SECONDS) {
          activeSeconds += gap;
        }
      }
    };

    for (const event of sessionEvents) {
      if (event.role === "user") {
        flushTurn();
        userPromptAt = event.timestamp;
        turnStart = null;
        turnEnd = null;
        assistantCountInTurn = 0;
        waitingForFirstResponse = true;
      } else if (waitingForFirstResponse) {
        turnStart = event.timestamp;
        turnEnd = event.timestamp;
        assistantCountInTurn = 1;
        waitingForFirstResponse = false;
      } else if (turnStart !== null) {
        turnEnd = event.timestamp;
        assistantCountInTurn += 1;
      }
    }
    flushTurn();

    if (activeSeconds === 0 && durationSeconds > 0) {
      const timedMs = timedDurationBySession.get(sessionId) ?? 0;
      if (timedMs > 0) {
        activeSeconds = Math.min(Math.round(timedMs / 1000), durationSeconds);
      }
    }

    if (
      activeSeconds === 0 &&
      sessionEvents.length > 1 &&
      durationSeconds > 0
    ) {
      let clusteredSeconds = 0;
      for (let i = 1; i < sessionEvents.length; i++) {
        const gap = Math.round(
          (sessionEvents[i].timestamp.getTime() -
            sessionEvents[i - 1].timestamp.getTime()) /
            1000,
        );
        if (gap > 0 && gap <= MAX_CLUSTER_GAP_SECONDS) {
          clusteredSeconds += gap;
        }
      }
      activeSeconds = Math.min(clusteredSeconds, durationSeconds);
    }

    activeSeconds = Math.max(0, Math.min(activeSeconds, durationSeconds));

    const userPromptHours = new Array(24).fill(0);
    let userMessageCount = 0;
    for (const event of sessionEvents) {
      if (event.role === "user") {
        userMessageCount++;
        userPromptHours[event.timestamp.getUTCHours()]++;
      }
    }

    const modelUsages = Array.from(
      usageBySession.get(sessionId)?.values() ?? [],
    ).sort((left, right) => {
      if (right.totalTokens !== left.totalTokens) {
        return right.totalTokens - left.totalTokens;
      }

      return left.model.localeCompare(right.model);
    });
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cachedTokens = 0;
    let cacheCreationTokens = 0;
    let totalTokens = 0;
    for (const usage of modelUsages) {
      inputTokens += usage.inputTokens;
      outputTokens += usage.outputTokens;
      reasoningTokens += usage.reasoningTokens;
      cachedTokens += usage.cachedTokens;
      cacheCreationTokens += usage.cacheCreationTokens ?? 0;
      totalTokens += usage.totalTokens;
    }
    const primaryModel = modelUsages[0]?.model ?? "";

    const sessionHash = createHash("sha256")
      .update(sessionId)
      .digest("hex")
      .slice(0, 16);

    sessions.push({
      source: first.source,
      project: first.project || "unknown",
      sessionHash,
      hostname: host,
      firstMessageAt: first.timestamp.toISOString(),
      lastMessageAt: last.timestamp.toISOString(),
      durationSeconds,
      activeSeconds,
      messageCount: sessionEvents.length,
      userMessageCount,
      userPromptHours,
      inputTokens,
      outputTokens,
      reasoningTokens,
      cachedTokens,
      cacheCreationTokens,
      totalTokens,
      primaryModel,
      modelUsages,
    });
  }

  return sessions;
}

/**
 * Add hostname to sessions after privacy filtering
 */
export function addHostnameToSessions(sessions: SessionMetadata[]): void {
  const host = hostname().replace(/\.local$/, "");
  for (const s of sessions) {
    s.hostname = host;
  }
}
