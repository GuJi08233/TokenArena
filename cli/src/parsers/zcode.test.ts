import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { ZCodeParser } from "./zcode";

const makeTempDir = useTempDirs();

describe("ZCodeParser", () => {
  it("parses ZCode model usage and session metadata from sqlite rows", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(targetDbPath: string, query: string) => {
        expect(targetDbPath).toBe(dbPath);

        if (query.includes("FROM model_usage")) {
          return [
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "gpt-5.5",
              startedAt: 1782022744909,
              inputTokens: 100,
              outputTokens: 40,
              reasoningTokens: 10,
              cacheReadInputTokens: 25,
            },
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "gpt-5.5",
              startedAt: 1782022856087,
              inputTokens: 50,
              outputTokens: 20,
              reasoningTokens: 0,
              cacheReadInputTokens: 5,
            },
          ] as TRow[];
        }

        if (query.includes("FROM session")) {
          return [
            {
              id: "sess-1",
              directory: "C:\\work\\TokenArena",
              timeCreated: 1782022744898,
              timeUpdated: 1782022861329,
            },
          ] as TRow[];
        }

        if (query.includes("FROM message")) {
          return [
            {
              sessionId: "sess-1",
              timeCreated: 1782022744898,
              data: JSON.stringify({
                role: "user",
                time: { created: 1782022744898 },
              }),
            },
            {
              sessionId: "sess-1",
              timeCreated: 1782022744909,
              data: JSON.stringify({
                role: "assistant",
                time: { created: 1782022744909 },
              }),
            },
            {
              sessionId: "sess-1",
              timeCreated: 1782022856080,
              data: JSON.stringify({
                role: "user",
                time: { created: 1782022856080 },
              }),
            },
          ] as TRow[];
        }

        if (query.includes("FROM turn_usage")) {
          return [
            { sessionId: "sess-1", durationMs: 5963 },
            { sessionId: "sess-1", durationMs: 5242 },
          ] as TRow[];
        }

        return [];
      },
    });

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "zcode",
      model: "gpt-5.5",
      project: "TokenArena",
      inputTokens: 120,
      outputTokens: 50,
      reasoningTokens: 10,
      cachedTokens: 30,
      totalTokens: 210,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "zcode",
      project: "TokenArena",
      durationSeconds: 111,
      activeSeconds: 11,
      messageCount: 3,
      userMessageCount: 2,
      inputTokens: 120,
      outputTokens: 50,
      reasoningTokens: 10,
      cachedTokens: 30,
      totalTokens: 210,
      primaryModel: "gpt-5.5",
    });
  });

  it("does not count the cache and reasoning subsets of ZCode totals twice", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM model_usage")) {
          return [
            // Real rows: provider_total_tokens was 106975 and 52598.
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "glm-5.3-flash",
              startedAt: 1782022744909,
              inputTokens: 106205,
              outputTokens: 770,
              reasoningTokens: 0,
              cacheReadInputTokens: 106112,
              cacheCreationInputTokens: 0,
            },
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "deepseek-v4.1-flash",
              startedAt: 1782022756087,
              inputTokens: 51965,
              outputTokens: 633,
              reasoningTokens: 453,
              cacheReadInputTokens: 51712,
              cacheCreationInputTokens: 0,
            },
            // Anthropic usage as the AI SDK reports it: the input total is
            // 120 uncached + 2000 cache writes + 30000 cache reads.
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "claude-sonnet-5-5",
              startedAt: 1782022766087,
              inputTokens: 32120,
              outputTokens: 500,
              reasoningTokens: 0,
              cacheReadInputTokens: 30000,
              cacheCreationInputTokens: 2000,
            },
          ] as TRow[];
        }

        if (query.includes("FROM session")) {
          return [
            {
              id: "sess-1",
              directory: "C:\\work\\TokenArena",
              timeCreated: 1782022744898,
              timeUpdated: 1782022861329,
            },
          ] as TRow[];
        }

        return [];
      },
    });

    const result = await parser.parse();

    expect(result.buckets).toHaveLength(3);
    expect(result.buckets).toMatchObject([
      {
        model: "glm-5.3-flash",
        inputTokens: 93,
        outputTokens: 770,
        reasoningTokens: 0,
        cachedTokens: 106112,
        cacheCreationTokens: 0,
        totalTokens: 106975,
      },
      {
        model: "deepseek-v4.1-flash",
        inputTokens: 253,
        outputTokens: 180,
        reasoningTokens: 453,
        cachedTokens: 51712,
        cacheCreationTokens: 0,
        totalTokens: 52598,
      },
      {
        model: "claude-sonnet-5-5",
        inputTokens: 120,
        outputTokens: 500,
        reasoningTokens: 0,
        cachedTokens: 30000,
        cacheCreationTokens: 2000,
        totalTokens: 32620,
      },
    ]);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      inputTokens: 466,
      outputTokens: 1450,
      reasoningTokens: 453,
      cachedTokens: 187824,
      cacheCreationTokens: 2000,
      totalTokens: 192193,
      primaryModel: "glm-5.3-flash",
    });
  });

  it("clamps activeSeconds to the session duration when turn durations overlap", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM model_usage")) {
          return [
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "gpt-5.5",
              startedAt: 1782022744909,
              inputTokens: 100,
              outputTokens: 40,
              reasoningTokens: 0,
              cacheReadInputTokens: 0,
            },
          ] as TRow[];
        }

        if (query.includes("FROM message")) {
          return [
            {
              sessionId: "sess-1",
              timeCreated: 1782022744898,
              data: JSON.stringify({
                role: "user",
                time: { created: 1782022744898 },
              }),
            },
            {
              sessionId: "sess-1",
              timeCreated: 1782022856080,
              data: JSON.stringify({
                role: "assistant",
                time: { created: 1782022856080 },
              }),
            },
          ] as TRow[];
        }

        if (query.includes("FROM turn_usage")) {
          // 200s + 150s of overlapping turns inside a 111s session.
          return [
            { sessionId: "sess-1", durationMs: 200_000 },
            { sessionId: "sess-1", durationMs: 150_000 },
          ] as TRow[];
        }

        return [];
      },
    });

    const result = await parser.parse();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      durationSeconds: 111,
      activeSeconds: 111,
    });
  });

  it("returns buckets when session queries fail", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM model_usage")) {
          return [
            {
              sessionId: "sess-1",
              directory: "C:\\work\\TokenArena",
              model: "gpt-5.5",
              startedAt: 1782022744909,
              inputTokens: 10,
              outputTokens: 20,
              reasoningTokens: 0,
              cacheReadInputTokens: 5,
            },
          ] as TRow[];
        }

        throw new Error("session table missing");
      },
    });

    const result = await parser.parse();

    expect(result.sessions).toEqual([]);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "zcode",
      model: "gpt-5.5",
      project: "TokenArena",
      inputTokens: 5,
      outputTokens: 20,
      cachedTokens: 5,
      totalTokens: 30,
    });
  });

  it("folds single-level and nested subagent sessions into the root parent without counting delegated user prompts", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-subagents-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM model_usage")) {
          return [
            {
              sessionId: "root-1",
              directory: "C:\\work\\TokenArena",
              model: "step-5",
              startedAt: 1782022740000,
              inputTokens: 1000,
              outputTokens: 200,
              reasoningTokens: 50,
              cacheReadInputTokens: 400,
              cacheCreationInputTokens: 0,
            },
            {
              sessionId: "child-1",
              directory: "C:\\work\\OtherWorktree",
              model: "step-5",
              startedAt: 1782022800000,
              inputTokens: 500,
              outputTokens: 100,
              reasoningTokens: 20,
              cacheReadInputTokens: 200,
              cacheCreationInputTokens: 0,
            },
            {
              sessionId: "grandchild-1",
              directory: "C:\\work\\TokenArena",
              model: "gpt-5.4",
              startedAt: 1782022860000,
              inputTokens: 300,
              outputTokens: 60,
              reasoningTokens: 0,
              cacheReadInputTokens: 100,
              cacheCreationInputTokens: 0,
            },
          ] as TRow[];
        }

        if (query.includes("FROM session")) {
          return [
            // Intentionally list children before parent to verify root project wins.
            {
              id: "child-1",
              parentId: "root-1",
              directory: "C:\\work\\OtherWorktree",
              timeCreated: 1782022800000,
              timeUpdated: 1782022850000,
            },
            {
              id: "grandchild-1",
              parentId: "child-1",
              directory: "C:\\work\\TokenArena",
              timeCreated: 1782022860000,
              timeUpdated: 1782022920000,
            },
            {
              id: "root-1",
              parentId: null,
              directory: "C:\\work\\TokenArena",
              timeCreated: 1782022740000,
              timeUpdated: 1782022900000,
            },
          ] as TRow[];
        }

        if (query.includes("FROM message")) {
          return [
            {
              sessionId: "root-1",
              timeCreated: 1782022740000,
              data: JSON.stringify({
                role: "user",
                time: { created: 1782022740000 },
              }),
            },
            {
              sessionId: "root-1",
              timeCreated: 1782022750000,
              data: JSON.stringify({
                role: "assistant",
                time: { created: 1782022750000 },
              }),
            },
            {
              sessionId: "child-1",
              timeCreated: 1782022800000,
              data: JSON.stringify({
                role: "user",
                time: { created: 1782022800000 },
              }),
            },
            {
              sessionId: "child-1",
              timeCreated: 1782022830000,
              data: JSON.stringify({
                role: "assistant",
                time: { created: 1782022830000 },
              }),
            },
            {
              sessionId: "grandchild-1",
              timeCreated: 1782022860000,
              data: JSON.stringify({
                role: "user",
                time: { created: 1782022860000 },
              }),
            },
            {
              sessionId: "grandchild-1",
              timeCreated: 1782022920000,
              data: JSON.stringify({
                role: "assistant",
                time: { created: 1782022920000 },
              }),
            },
          ] as TRow[];
        }

        if (query.includes("FROM turn_usage")) {
          return [
            { sessionId: "root-1", durationMs: 20_000 },
            { sessionId: "child-1", durationMs: 15_000 },
            { sessionId: "grandchild-1", durationMs: 10_000 },
          ] as TRow[];
        }

        return [];
      },
    });

    const result = await parser.parse();

    // Buckets preserve each model_usage row's own project so historical bucket keys stay stable.
    expect(result.buckets).toHaveLength(3);
    expect(result.buckets.map((bucket) => bucket.project).sort()).toEqual([
      "OtherWorktree",
      "TokenArena",
      "TokenArena",
    ]);

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "zcode",
      project: "TokenArena",
      firstMessageAt: new Date(1782022740000).toISOString(),
      lastMessageAt: new Date(1782022920000).toISOString(),
      durationSeconds: 180,
      activeSeconds: 45,
      // 2 root messages + 2 subagent assistant replies (2 delegated user prompts excluded)
      messageCount: 4,
      userMessageCount: 1,
      inputTokens: 1100,
      outputTokens: 290,
      reasoningTokens: 70,
      cachedTokens: 700,
      totalTokens: 2160,
      primaryModel: "step-5",
    });
    expect(result.sessions[0]?.modelUsages).toHaveLength(2);
  });

  it("handles parent cycles, orphan parentIds, and legacy databases without parent_id", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-edge-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const cycleParser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM session")) {
          return [
            {
              id: "cycle-b",
              parentId: "cycle-a",
              directory: "C:\\work\\Cycle",
              timeCreated: 1782022740000,
              timeUpdated: 1782022760000,
            },
            {
              id: "cycle-a",
              parentId: "cycle-b",
              directory: "C:\\work\\Cycle",
              timeCreated: 1782022750000,
              timeUpdated: 1782022780000,
            },
            {
              id: "orphan-1",
              parentId: "missing-parent",
              directory: "C:\\work\\Orphan",
              timeCreated: 1782022800000,
              timeUpdated: 1782022820000,
            },
          ] as TRow[];
        }
        return [];
      },
    });

    const cycleResult = await cycleParser.parse();
    expect(cycleResult.sessions).toHaveLength(2);
    expect(
      cycleResult.sessions.map((session) => session.project).sort(),
    ).toEqual(["Cycle", "Orphan"]);

    const legacyQueries: string[] = [];
    const legacyParser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        legacyQueries.push(query);
        if (query.includes("parent_id")) {
          throw new Error("no such column: parent_id");
        }
        if (query.includes("FROM session")) {
          return [
            {
              id: "legacy-1",
              directory: "C:\\work\\Legacy",
              timeCreated: 1782022740000,
              timeUpdated: 1782022760000,
            },
          ] as TRow[];
        }
        return [];
      },
    });

    const legacyResult = await legacyParser.parse();
    expect(legacyResult.sessions).toHaveLength(1);
    expect(legacyResult.sessions[0]?.project).toBe("Legacy");
    expect(legacyQueries.some((q) => q.includes("parent_id"))).toBe(true);
  });

  it("projects json_extract in MESSAGE_QUERY, falls back when dataTimeCreated is null/0, and rejects null/0 startedAt", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-null-ts-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    let messageQuery = "";
    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM model_usage")) {
          return [
            {
              sessionId: "sess-1",
              directory: "/work/repo",
              model: "gpt-5.5",
              startedAt: null,
              inputTokens: 100,
              outputTokens: 50,
            },
            {
              sessionId: "sess-1",
              directory: "/work/repo",
              model: "gpt-5.5",
              startedAt: 0,
              inputTokens: 100,
              outputTokens: 50,
            },
            {
              sessionId: "sess-1",
              directory: "/work/repo",
              model: "gpt-5.5",
              startedAt: 1782022744909,
              inputTokens: 80,
              outputTokens: 20,
              reasoningTokens: 0,
              cacheReadInputTokens: 0,
              cacheCreationInputTokens: 0,
            },
          ] as TRow[];
        }
        if (query.includes("FROM session")) {
          return [
            {
              id: "sess-1",
              directory: "/work/repo",
              timeCreated: null,
              timeUpdated: "",
            },
          ] as TRow[];
        }
        if (query.includes("FROM message")) {
          messageQuery = query;
          return [
            {
              sessionId: "sess-1",
              timeCreated: 1782022744898,
              role: "user",
              dataTimeCreated: null,
            },
            {
              sessionId: "sess-1",
              timeCreated: 1782022754898,
              role: "assistant",
              dataTimeCreated: "",
            },
          ] as TRow[];
        }
        return [];
      },
    });

    const result = await parser.parse();
    expect(messageQuery).toContain("json_extract(data, '$.role') as role");
    expect(messageQuery).toContain(
      "json_extract(data, '$.time.created') as dataTimeCreated",
    );
    expect(messageQuery).not.toMatch(/,\s*data\s+FROM message/);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.totalTokens).toBe(100);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      firstMessageAt: new Date(1782022744898).toISOString(),
      lastMessageAt: new Date(1782022754898).toISOString(),
      durationSeconds: 10,
      messageCount: 2,
      userMessageCount: 1,
    });
  });

  it("marks incomplete when session queries fail with busy/buffer errors rather than missing tables", async () => {
    const dataDir = makeTempDir("tokenarena-zcode-busy-");
    const dbPath = join(dataDir, "db.sqlite");
    writeFileSync(dbPath, "", "utf-8");

    const parser = new ZCodeParser({
      dbPath,
      queryRows: async <TRow>(_targetDbPath: string, query: string) => {
        if (query.includes("FROM model_usage")) {
          return [
            {
              sessionId: "sess-1",
              directory: "/work/repo",
              model: "gpt-5.5",
              startedAt: 1782022744909,
              inputTokens: 10,
              outputTokens: 20,
            },
          ] as TRow[];
        }
        throw new Error("SQLITE_BUSY: database is locked");
      },
    });

    const result = await parser.parse();
    expect(result.incomplete).toBe(true);
    expect(result.sessions).toEqual([]);
    expect(result.buckets).toHaveLength(1);
  });
});
