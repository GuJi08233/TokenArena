import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockQuery } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
}));

vi.mock("../infrastructure/sqlite", () => ({
  withSqliteReadonlySession: vi.fn(
    async <T>(
      dbPath: string,
      run: (session: {
        nativeBlobs: boolean;
        query: <TRow>(sql: string) => TRow[];
      }) => T | Promise<T>,
    ) =>
      run({
        nativeBlobs: false,
        query: <TRow>(sql: string) => mockQuery(dbPath, sql) as TRow[],
      }),
  ),
}));

// Mock existsSync
vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
}));

import { existsSync } from "node:fs";
import { withSqliteReadonlySession } from "../infrastructure/sqlite";
import { getMimocodeDbPaths, MimocodeParser } from "./mimocode";

const mockWithSqliteReadonlySession = vi.mocked(withSqliteReadonlySession);
const mockExistsSync = vi.mocked(existsSync);

describe("MimocodeParser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps MiMoCode cache creation separate from cache reads", async () => {
    mockExistsSync.mockReturnValue(true);
    mockQuery
      .mockReturnValueOnce([
        {
          sessionId: "cache-only",
          modelID: "mimo-v2.5",
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 125,
          timeCreated: 1768471200000,
          directory: "/project",
        },
      ])
      .mockReturnValueOnce([
        {
          sessionId: "cache-only",
          role: "assistant",
          timeCreated: 1768471200000,
        },
      ]);
    const result = await new MimocodeParser(() => ["fixture.db"]).parse();
    expect(mockWithSqliteReadonlySession).toHaveBeenCalledTimes(1);
    expect(result.buckets[0]).toMatchObject({
      source: "mimocode",
      cachedTokens: 0,
      cacheCreationTokens: 125,
      totalTokens: 125,
    });
    expect(result.sessions[0]).toMatchObject({
      cacheCreationTokens: 125,
      totalTokens: 125,
    });
  });

  it("respects XDG_DATA_HOME dynamically when resolving database paths", () => {
    const paths = getMimocodeDbPaths({
      XDG_DATA_HOME: "/custom/xdg",
    });
    expect(paths).toContain(join("/custom/xdg", "mimocode", "mimocode.db"));
  });

  it("isInstalled returns true when db path exists", () => {
    mockExistsSync.mockReturnValueOnce(true);
    const parser = new MimocodeParser(() => ["/test/mimocode.db"]);
    expect(parser.isInstalled()).toBe(true);
  });

  it("isInstalled returns false when no paths exist", () => {
    mockExistsSync.mockReturnValue(false);
    const parser = new MimocodeParser(() => ["/nonexistent/path/mimocode.db"]);
    expect(parser.isInstalled()).toBe(false);
  });

  it("returns empty when no database files exist", async () => {
    mockExistsSync.mockReturnValue(false);
    const parser = new MimocodeParser(() => ["/nonexistent/path/mimocode.db"]);
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });

  it("parses assistant messages with token usage using a single read-only session per DB", async () => {
    mockExistsSync.mockReturnValue(true);

    mockQuery
      .mockReturnValueOnce([
        {
          sessionId: "ses_test1",
          modelID: "mimo-v2.5-pro",
          inputTokens: 1000,
          outputTokens: 500,
          reasoningTokens: 100,
          cacheReadTokens: 2000,
          cacheWriteTokens: 0,
          timeCreated: 1780484742822,
          directory: "/home/user/my-project",
        },
        {
          sessionId: "ses_test1",
          modelID: "mimo-v2.5-pro",
          inputTokens: 500,
          outputTokens: 200,
          reasoningTokens: 50,
          cacheReadTokens: 1000,
          cacheWriteTokens: 0,
          timeCreated: 1780484800000,
          directory: "/home/user/my-project",
        },
      ])
      .mockReturnValueOnce([
        {
          sessionId: "ses_test1",
          role: "user",
          timeCreated: 1780484742000,
        },
        {
          sessionId: "ses_test1",
          role: "assistant",
          timeCreated: 1780484742822,
        },
        {
          sessionId: "ses_test1",
          role: "user",
          timeCreated: 1780484790000,
        },
        {
          sessionId: "ses_test1",
          role: "assistant",
          timeCreated: 1780484800000,
        },
      ]);

    const parser = new MimocodeParser(() => ["/test/mimocode.db"]);
    const result = await parser.parse();

    expect(mockWithSqliteReadonlySession).toHaveBeenCalledTimes(1);
    expect(result.buckets.length).toBeGreaterThan(0);
    const bucket = result.buckets[0];
    expect(bucket.source).toBe("mimocode");
    expect(bucket.inputTokens).toBe(1500);
    expect(bucket.outputTokens).toBe(700);
    expect(bucket.reasoningTokens).toBe(150);
    expect(bucket.cachedTokens).toBe(3000);
    expect(bucket.model).toBe("mimo-v2.5-pro");
    expect(bucket.project).toBe("my-project");

    expect(result.sessions.length).toBeGreaterThan(0);
    expect(result.sessions[0].source).toBe("mimocode");
    expect(result.sessions[0].project).toBe("my-project");
    expect(result.sessions[0].activeSeconds).toBe(11);
  });

  it("skips messages with zero token usage", async () => {
    mockExistsSync.mockReturnValue(true);

    mockQuery
      .mockReturnValueOnce([
        {
          sessionId: "ses_test2",
          modelID: "mimo-v2.5-pro",
          inputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          timeCreated: 1780484742822,
          directory: "/home/user/empty-project",
        },
      ])
      .mockReturnValueOnce([]);

    const parser = new MimocodeParser(() => ["/test/mimocode.db"]);
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
  });

  it("handles unknown model ID", async () => {
    mockExistsSync.mockReturnValue(true);

    mockQuery
      .mockReturnValueOnce([
        {
          sessionId: "ses_test3",
          modelID: null,
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          timeCreated: 1780484742822,
          directory: "/home/user/unknown-model-project",
        },
      ])
      .mockReturnValueOnce([]);

    const parser = new MimocodeParser(() => ["/test/mimocode.db"]);
    const result = await parser.parse();

    if (result.buckets.length > 0) {
      expect(result.buckets[0].model).toBe("unknown");
    }
  });

  it("extracts project name from directory path", async () => {
    mockExistsSync.mockReturnValue(true);

    mockQuery
      .mockReturnValueOnce([
        {
          sessionId: "ses_test4",
          modelID: "gpt-4",
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          timeCreated: 1780484742822,
          directory: "E:\\github\\TokenArena",
        },
      ])
      .mockReturnValueOnce([]);

    const parser = new MimocodeParser(() => ["/test/mimocode.db"]);
    const result = await parser.parse();

    if (result.buckets.length > 0) {
      expect(result.buckets[0].project).toBe("TokenArena");
    }
  });

  it("handles database read errors gracefully", async () => {
    mockExistsSync.mockReturnValue(true);
    mockQuery.mockImplementationOnce(() => {
      throw new Error("Database locked");
    });

    const parser = new MimocodeParser(() => ["/test/mimocode.db"]);
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
    expect(result.incomplete).toBe(true);
  });

  it("tool definition has correct id and name", () => {
    const parser = new MimocodeParser();
    expect(parser.tool.id).toBe("mimocode");
    expect(parser.tool.name).toBe("MiMoCode");
  });

  it("skips usage entries with missing or invalid timestamps instead of falling back to now", async () => {
    mockExistsSync.mockReturnValue(true);

    mockQuery
      .mockReturnValueOnce([
        {
          messageId: "msg-missing-ts",
          sessionId: "ses_no_ts",
          modelID: "mimo-v2.5",
          inputTokens: 100,
          outputTokens: 50,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          timeCreated: null,
          timeCompleted: null,
          directory: "/work/project-a",
        },
        {
          messageId: "msg-invalid-ts",
          sessionId: "ses_no_ts",
          modelID: "mimo-v2.5",
          inputTokens: 200,
          outputTokens: 50,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          timeCreated: "not-a-timestamp",
          directory: "/work/project-a",
        },
        {
          messageId: "msg-completed-fallback",
          sessionId: "ses_no_ts",
          modelID: "mimo-v2.5",
          inputTokens: 75,
          outputTokens: 25,
          reasoningTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          timeCreated: null,
          timeCompleted: 1768471200000,
          directory: "/work/project-a",
        },
      ])
      .mockReturnValueOnce([]);

    const result = await new MimocodeParser(() => [
      "/test/mimocode.db",
    ]).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 75,
      outputTokens: 25,
      totalTokens: 100,
      project: "project-a",
    });
  });

  it("resolves session project from directory and deduplicates across multiple databases by (sessionId, messageId)", async () => {
    mockExistsSync.mockReturnValue(true);

    const sharedMessage = {
      messageId: "msg-1",
      sessionId: "ses_shared",
      modelID: "mimo-v2.5-pro",
      inputTokens: 400,
      outputTokens: 100,
      reasoningTokens: 20,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      timeCreated: 1768471200000,
      directory: "/work/tokenarena",
    };
    const db2OnlyMessage = {
      messageId: "msg-2",
      sessionId: "ses_shared",
      modelID: "mimo-v2.5-pro",
      inputTokens: 200,
      outputTokens: 50,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      timeCreated: 1768471210000,
      directory: "/work/tokenarena",
    };
    const sharedUserEvent = {
      messageId: "msg-u1",
      sessionId: "ses_shared",
      role: "user",
      timeCreated: 1768471195000,
      directory: "/work/tokenarena",
    };
    const sharedAssistantEvent = {
      messageId: "msg-1",
      sessionId: "ses_shared",
      role: "assistant",
      timeCreated: 1768471200000,
      directory: "/work/tokenarena",
    };
    const db2AssistantEvent = {
      messageId: "msg-2",
      sessionId: "ses_shared",
      role: "assistant",
      timeCreated: 1768471210000,
      directory: "/work/tokenarena",
    };

    mockQuery
      // DB 1 messages & sessions
      .mockReturnValueOnce([sharedMessage])
      .mockReturnValueOnce([sharedUserEvent, sharedAssistantEvent])
      // DB 2 messages & sessions (overlapping sharedMessage + new db2OnlyMessage)
      .mockReturnValueOnce([sharedMessage, db2OnlyMessage])
      .mockReturnValueOnce([
        sharedUserEvent,
        sharedAssistantEvent,
        db2AssistantEvent,
      ]);

    const parser = new MimocodeParser(() => [
      "/db1/mimocode.db",
      "/db2/mimocode.db",
    ]);
    const result = await parser.parse();

    expect(mockWithSqliteReadonlySession).toHaveBeenCalledTimes(2);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "tokenarena",
      inputTokens: 600,
      outputTokens: 150,
      reasoningTokens: 20,
      cachedTokens: 50,
      cacheCreationTokens: 10,
      totalTokens: 830,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "mimocode",
      project: "tokenarena",
      messageCount: 3,
      userMessageCount: 1,
      inputTokens: 600,
      outputTokens: 150,
      totalTokens: 830,
      primaryModel: "mimo-v2.5-pro",
    });
  });

  it("falls back cleanly within one session when session table or m.id column is missing and ignores non-string/non-number timestamps", async () => {
    mockExistsSync.mockReturnValue(true);

    mockQuery.mockImplementation((_dbPath: string, query: string) => {
      if (query.includes("LEFT JOIN session")) {
        throw new Error("no such table: session");
      }
      if (query.includes("COALESCE(m.id")) {
        throw new Error("no such column: m.id");
      }
      if (query.includes("$.tokens.input")) {
        return [
          {
            messageId: "legacy-1",
            sessionId: "ses_legacy",
            modelID: "mimo-v2.5",
            inputTokens: 120,
            outputTokens: 30,
            reasoningTokens: true,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            timeCreated: 1768471200000,
            directory: null,
          },
          {
            messageId: "bad-bool-ts",
            sessionId: "ses_legacy",
            modelID: "mimo-v2.5",
            inputTokens: 999,
            outputTokens: 1,
            reasoningTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            timeCreated: true,
            directory: null,
          },
        ];
      }
      return [
        {
          messageId: "legacy-1",
          sessionId: "ses_legacy",
          role: "assistant",
          timeCreated: 1768471200000,
          directory: null,
        },
      ];
    });

    const result = await new MimocodeParser(() => [
      "/test/legacy-mimocode.db",
    ]).parse();

    expect(mockWithSqliteReadonlySession).toHaveBeenCalledTimes(1);
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "unknown",
      inputTokens: 120,
      outputTokens: 30,
      reasoningTokens: 0,
      totalTokens: 150,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      project: "unknown",
      totalTokens: 150,
    });
  });
});
