import { describe, expect, it } from "vitest";
import {
  buildDesktopUsageReport,
  buildLocalUsageDashboardData,
} from "./local-usage-summary";
import type { SessionMetadata, TokenBucket } from "./types";

function bucket(overrides: Partial<TokenBucket> = {}): TokenBucket {
  return {
    source: "codex",
    model: "gpt-5.4",
    project: "tokens-burned",
    bucketStart: "2026-05-10T08:00:00.000Z",
    hostname: "host",
    inputTokens: 100,
    outputTokens: 50,
    cachedTokens: 25,
    cacheCreationTokens: 0,
    reasoningTokens: 10,
    totalTokens: 185,
    ...overrides,
  };
}

function session(overrides: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    source: "codex",
    project: "tokens-burned",
    sessionHash: "session-1",
    hostname: "host",
    firstMessageAt: "2026-05-10T08:00:00.000Z",
    lastMessageAt: "2026-05-10T08:30:00.000Z",
    durationSeconds: 1800,
    activeSeconds: 600,
    messageCount: 6,
    userMessageCount: 3,
    userPromptHours: [8],
    inputTokens: 100,
    outputTokens: 50,
    cachedTokens: 25,
    cacheCreationTokens: 0,
    reasoningTokens: 10,
    totalTokens: 185,
    primaryModel: "gpt-5.4",
    modelUsages: [],
    ...overrides,
  };
}

describe("buildLocalUsageDashboardData", () => {
  it("groups local usage by tool and builds ranked summaries", () => {
    const data = buildLocalUsageDashboardData({
      tools: [
        { id: "codex", name: "Codex CLI" },
        { id: "qwen-code", name: "Qwen Code" },
        { id: "unused-tool", name: "Unused Tool" },
      ],
      buckets: [
        bucket(),
        bucket({
          model: "claude-sonnet-4.5",
          project: "other-project",
          totalTokens: 300,
          inputTokens: 200,
          outputTokens: 100,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
        }),
        bucket({
          source: "qwen-code",
          model: "qwen3-coder",
          project: "tokens-burned",
          totalTokens: 90,
          inputTokens: 70,
          outputTokens: 20,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
        }),
      ],
      sessions: [session(), session({ sessionHash: "session-2" })],
    });

    expect(data.totals.totalTokens).toBe(575);
    expect(data.totals.sessions).toBe(2);
    expect(data.tools.map((tool) => tool.source)).toEqual([
      "codex",
      "qwen-code",
    ]);

    const codex = data.tools[0];
    expect(codex.name).toBe("Codex CLI");
    expect(codex.totals.totalTokens).toBe(485);
    expect(codex.totals.sessions).toBe(2);
    expect(codex.topModels[0].name).toBe("claude-sonnet-4.5");
    expect(codex.topProjects[0].name).toBe("other-project");
  });

  it("does not include tools that have no parsed usage", () => {
    const data = buildLocalUsageDashboardData({
      tools: [{ id: "codex", name: "Codex CLI" }],
      buckets: [],
      sessions: [],
    });

    expect(data.totals.totalTokens).toBe(0);
    expect(data.tools).toHaveLength(0);
  });
});

describe("buildDesktopUsageReport", () => {
  it("computes multi-range summaries, 4-category token totals, and hourly/daily series", () => {
    const now = new Date(2026, 4, 10, 15, 30, 0);
    const todayMorning = new Date(2026, 4, 10, 9, 0, 0).toISOString();
    const threeDaysAgo = new Date(2026, 4, 7, 14, 0, 0).toISOString();
    const twentyDaysAgo = new Date(2026, 3, 20, 11, 0, 0).toISOString();
    const sixtyDaysAgo = new Date(2026, 2, 10, 11, 0, 0).toISOString();

    const report = buildDesktopUsageReport({
      now,
      tools: [
        { id: "codex", name: "Codex CLI" },
        { id: "claude-code", name: "Claude Code" },
        { id: "cursor", name: "Cursor" },
      ],
      detectedToolIds: ["codex", "claude-code"],
      parserResults: [
        { source: "codex", buckets: 3, sessions: 2, cached: true },
        { source: "claude-code", buckets: 1, sessions: 1, cached: false },
      ],
      failedSources: ["cursor"],
      buckets: [
        bucket({
          source: "codex",
          bucketStart: todayMorning,
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 20,
          cacheCreationTokens: 5,
          reasoningTokens: 10,
          totalTokens: 185,
        }),
        bucket({
          source: "claude-code",
          model: "claude-sonnet-4.5",
          bucketStart: threeDaysAgo,
          inputTokens: 200,
          outputTokens: 100,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 300,
        }),
        bucket({
          source: "codex",
          bucketStart: twentyDaysAgo,
          inputTokens: 400,
          outputTokens: 100,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 500,
        }),
        bucket({
          source: "codex",
          bucketStart: sixtyDaysAgo,
          inputTokens: 900,
          outputTokens: 100,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1000,
        }),
      ],
      sessions: [
        session({
          sessionHash: "s-today",
          lastMessageAt: todayMorning,
          totalTokens: 185,
        }),
        session({
          source: "claude-code",
          sessionHash: "s-7d",
          lastMessageAt: threeDaysAgo,
          totalTokens: 300,
        }),
      ],
    });

    expect(report.todayTokens).toBe(185);
    expect(report.totals.totalTokens).toBe(1985);
    expect(report.ranges.today.totals.totalTokens).toBe(185);
    expect(report.ranges.today.totals.cacheCreationTokens).toBe(5);
    expect(report.ranges.today.series).toHaveLength(24);
    expect(report.ranges.today.series[9]?.totalTokens).toBe(185);

    expect(report.ranges["7d"].totals.totalTokens).toBe(485);
    expect(report.ranges["7d"].series).toHaveLength(7);

    expect(report.ranges["30d"].totals.totalTokens).toBe(985);
    expect(report.ranges["30d"].series).toHaveLength(30);

    expect(report.ranges.all.totals.totalTokens).toBe(1985);
    expect(report.ranges.all.series).toHaveLength(4);
    expect(report.ranges.all.topTools[0]?.source).toBe("codex");
    expect(report.ranges.all.recentSessions).toHaveLength(2);

    const codexTool = report.tools.find((t) => t.id === "codex");
    const cursorTool = report.tools.find((t) => t.id === "cursor");
    expect(codexTool?.detected).toBe(true);
    expect(codexTool?.cached).toBe(true);
    expect(cursorTool?.failed).toBe(true);
  });
});
