import { createHash } from "node:crypto";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  ANALYTICS_SCHEMA_VERSION,
  MAX_ANALYTICS_REQUEST_ROWS,
  writeDesktopAnalyticsDb,
} from "./analytics-db";

let sqliteModule: typeof import("node:sqlite") | null = null;
try {
  sqliteModule = await import("node:sqlite");
} catch {
  sqliteModule = null;
}

const makeTempDir = useTempDirs("tokenarena-analytics-db-");

describe.skipIf(!sqliteModule)("worker/analytics-db", () => {
  it("writes schema, buckets, sessions, tools, and retained requests atomically", async () => {
    if (!sqliteModule) return;
    const dbPath = join(makeTempDir(), "desktop-analytics.sqlite");
    const now = new Date(2026, 11, 5, 18, 0, 0);
    const todayBucket = new Date(2026, 11, 5, 10, 0, 0).toISOString();
    const oldTs = now.getTime() - 120 * 24 * 60 * 60_000;
    const recentTs = now.getTime() - 60_000;

    const recentSessionId = "recent-sess";
    const recentSessionHash = createHash("sha256")
      .update(recentSessionId)
      .digest("hex")
      .slice(0, 16);

    const summary = await writeDesktopAnalyticsDb({
      dbPath,
      now,
      tools: [
        { id: "codex", name: "Codex CLI", dataDir: "/tmp/codex" },
        { id: "cursor", name: "Cursor", dataDir: "/tmp/cursor" },
      ],
      detectedToolIds: ["codex"],
      parserResults: [
        { source: "codex", buckets: 1, sessions: 1, cached: true },
      ],
      failedSources: [],
      buckets: [
        {
          source: "codex",
          model: "gpt-5.4",
          project: "TokenArena",
          bucketStart: todayBucket,
          hostname: "host",
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 25,
          cacheCreationTokens: 5,
          reasoningTokens: 10,
          totalTokens: 190,
        },
      ],
      sessions: [
        {
          source: "codex",
          project: "TokenArena",
          sessionHash: recentSessionHash,
          hostname: "host",
          firstMessageAt: todayBucket,
          lastMessageAt: todayBucket,
          durationSeconds: 300,
          activeSeconds: 120,
          messageCount: 4,
          userMessageCount: 2,
          userPromptHours: [10],
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 25,
          cacheCreationTokens: 5,
          reasoningTokens: 10,
          totalTokens: 190,
          primaryModel: "gpt-5.4",
          modelUsages: [
            {
              model: "gpt-5.4",
              inputTokens: 100,
              outputTokens: 50,
              cachedTokens: 25,
              cacheCreationTokens: 5,
              reasoningTokens: 10,
              totalTokens: 190,
            },
          ],
        },
      ],
      entries: [
        {
          ts: oldTs,
          source: "codex",
          model: "gpt-5.4",
          project: "TokenArena",
          sessionId: "old-sess",
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 2,
        },
        {
          ts: recentTs,
          source: "codex",
          model: "gpt-5.4",
          project: "TokenArena",
          sessionId: recentSessionId,
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 25,
          cacheCreationTokens: 5,
          reasoningTokens: 10,
          totalTokens: 190,
          durationMs: 4200,
          ttftMs: 700,
          timingEstimated: true,
        },
      ],
    });

    expect(summary.todayTokens).toBe(190);
    expect(summary.totalTokens).toBe(190);
    expect(summary.totalRequests).toBe(1);
    expect(summary.detectedToolsCount).toBe(1);
    expect(summary.totalToolsCount).toBe(2);

    const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaRow = db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(schemaRow.value).toBe(ANALYTICS_SCHEMA_VERSION);

      const reqRows = db
        .prepare(
          "SELECT session_id, total_tokens, duration_ms, ttft_ms, timing_estimated FROM requests",
        )
        .all() as Array<{
        session_id: string;
        total_tokens: number;
        duration_ms: number | null;
        ttft_ms: number | null;
        timing_estimated: number;
      }>;
      expect(reqRows).toEqual([
        {
          session_id: "recent-sess",
          total_tokens: 190,
          duration_ms: 4200,
          ttft_ms: 700,
          timing_estimated: 1,
        },
      ]);

      const sessionRows = db
        .prepare("SELECT session_hash, session_id FROM sessions")
        .all() as Array<{ session_hash: string; session_id: string | null }>;
      expect(sessionRows).toEqual([
        { session_hash: recentSessionHash, session_id: recentSessionId },
      ]);

      const toolRows = db
        .prepare("SELECT id, detected, cached, requests FROM tools ORDER BY id")
        .all() as Array<{
        id: string;
        detected: number;
        cached: number;
        requests: number;
      }>;
      expect(toolRows).toEqual([
        { id: "codex", detected: 1, cached: 1, requests: 1 },
        { id: "cursor", detected: 0, cached: 0, requests: 0 },
      ]);
      expect(MAX_ANALYTICS_REQUEST_ROWS).toBe(100_000);
    } finally {
      db.close();
    }
  });

  it("migrates legacy v1 schema cleanly to v2 without errors", async () => {
    if (!sqliteModule) return;
    const dbPath = join(makeTempDir(), "legacy-v1.sqlite");
    const legacy = new sqliteModule.DatabaseSync(dbPath);
    try {
      legacy.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta(key, value) VALUES ('schema_version', '1');
        CREATE TABLE requests (id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL);
        CREATE TABLE sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, session_hash TEXT NOT NULL);
      `);
    } finally {
      legacy.close();
    }

    const now = new Date(2026, 11, 5, 18, 0, 0);
    await writeDesktopAnalyticsDb({
      dbPath,
      now,
      tools: [{ id: "antigravity", name: "Antigravity", dataDir: "/tmp/ag" }],
      detectedToolIds: ["antigravity"],
      parserResults: [
        { source: "antigravity", buckets: 0, sessions: 0, cached: false },
      ],
      failedSources: [],
      buckets: [],
      sessions: [],
      entries: [
        {
          ts: now.getTime() - 1000,
          source: "antigravity",
          model: "gemini-4-neon",
          project: "TokenArena",
          sessionId: "conv-1",
          inputTokens: 1000,
          outputTokens: 600,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 1600,
          durationMs: 3000,
          ttftMs: 500,
        },
      ],
    });

    const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    try {
      const schemaRow = db
        .prepare("SELECT value FROM meta WHERE key = 'schema_version'")
        .get() as { value: string };
      expect(schemaRow.value).toBe("2");
      const req = db
        .prepare(
          "SELECT project, duration_ms, ttft_ms, timing_estimated FROM requests",
        )
        .get() as {
        project: string;
        duration_ms: number;
        ttft_ms: number;
        timing_estimated: number;
      };
      expect(req).toEqual({
        project: "TokenArena",
        duration_ms: 3000,
        ttft_ms: 500,
        timing_estimated: 0,
      });
    } finally {
      db.close();
    }
  });

  it("skips rewriting heavy tables when content is unchanged and updates meta across midnight", async () => {
    if (!sqliteModule) return;
    const dbPath = join(makeTempDir(), "fast-path.sqlite");
    const day1 = new Date(2026, 11, 5, 23, 58, 0);
    const day1Later = new Date(2026, 11, 5, 23, 59, 0);
    const day2 = new Date(2026, 11, 6, 0, 1, 0);
    const bucketIso = new Date(2026, 11, 5, 23, 30, 0).toISOString();
    const entryTs = new Date(2026, 11, 5, 23, 45, 0).getTime();

    const baseInput = {
      dbPath,
      tools: [{ id: "codex", name: "Codex CLI", dataDir: "/tmp/codex" }],
      detectedToolIds: ["codex"],
      parserResults: [
        { source: "codex", buckets: 1, sessions: 0, cached: false },
      ],
      failedSources: [],
      buckets: [
        {
          source: "codex",
          model: "gpt-5.4",
          project: "TokenArena",
          bucketStart: bucketIso,
          hostname: "host",
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
        },
      ],
      sessions: [],
      entries: [
        {
          ts: entryTs,
          source: "codex",
          model: "gpt-5.4",
          project: "TokenArena",
          sessionId: "sess-1",
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 150,
        },
      ],
    };

    const first = await writeDesktopAnalyticsDb({ ...baseInput, now: day1 });
    expect(first.todayTokens).toBe(150);

    const second = await writeDesktopAnalyticsDb({
      ...baseInput,
      now: day1Later,
      parserResults: [
        { source: "codex", buckets: 1, sessions: 0, cached: true },
      ],
    });
    expect(second.todayTokens).toBe(150);
    expect(second.generatedAt).toBe(day1Later.toISOString());

    const third = await writeDesktopAnalyticsDb({
      ...baseInput,
      now: day2,
      parserResults: [
        { source: "codex", buckets: 1, sessions: 0, cached: true },
      ],
    });
    expect(third.todayTokens).toBe(0);
    expect(third.generatedAt).toBe(day2.toISOString());

    const db = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    try {
      // AUTOINCREMENT ids remain 1 because buckets/requests were not deleted & re-inserted.
      const bucketRow = db.prepare("SELECT id FROM buckets").get() as {
        id: number;
      };
      const reqRow = db.prepare("SELECT id FROM requests").get() as {
        id: number;
      };
      expect(bucketRow.id).toBe(1);
      expect(reqRow.id).toBe(1);

      const metaRows = db
        .prepare("SELECT key, value FROM meta")
        .all() as Array<{
        key: string;
        value: string;
      }>;
      const meta = new Map(metaRows.map((r) => [r.key, r.value]));
      expect(meta.get("generated_at")).toBe(day2.toISOString());
      expect(meta.get("today_tokens")).toBe("0");

      const toolRow = db
        .prepare("SELECT cached FROM tools WHERE id = 'codex'")
        .get() as { cached: number };
      expect(toolRow.cached).toBe(1);
    } finally {
      db.close();
    }

    // Mutating entries invalidates content_signature and rewrites requests cleanly.
    const fourth = await writeDesktopAnalyticsDb({
      ...baseInput,
      now: day2,
      entries: [
        ...baseInput.entries,
        {
          ts: day2.getTime() - 10_000,
          source: "codex",
          model: "gpt-5.4",
          project: "TokenArena",
          sessionId: "sess-2",
          inputTokens: 20,
          outputTokens: 10,
          cachedTokens: 0,
          cacheCreationTokens: 0,
          reasoningTokens: 0,
          totalTokens: 30,
        },
      ],
    });
    expect(fourth.totalRequests).toBe(2);

    const dbAfter = new sqliteModule.DatabaseSync(dbPath, { readOnly: true });
    try {
      const reqCount = dbAfter
        .prepare("SELECT COUNT(*) AS cnt FROM requests")
        .get() as { cnt: number };
      expect(reqCount.cnt).toBe(2);
    } finally {
      dbAfter.close();
    }
  });
});
