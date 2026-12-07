import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { DevinParser, getDevinSessionsDir } from "./devin";
import { getParser } from "./registry";

const temp = useTempDirs("tokenarena-devin-");
const at = Date.UTC(2026, 10, 13, 4, 10, 5);

function assistant(requestId: string, overrides: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    message_id: `message-${requestId}`,
    metadata: {
      request_id: requestId,
      generation_model: "swe-2-high",
      created_at: new Date(at).toISOString(),
      metrics: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_tokens: 30,
        cache_creation_tokens: 40,
      },
      ...overrides,
    },
  };
}

function databaseParser(
  sessions: Record<string, unknown>[],
  nodes: Record<string, unknown>[],
) {
  const sessionsDir = temp();
  writeFileSync(join(sessionsDir, "sessions.db"), "test double");
  const queryRows = vi.fn(
    async (_path: string, query: string): Promise<unknown[]> =>
      query.includes("FROM sessions") ? sessions : nodes,
  );
  return {
    parser: new DevinParser({
      sessionsDir,
      queryRows: async <TRow>(path: string, query: string) =>
        (await queryRows(path, query)) as TRow[],
    }),
    queryRows,
  };
}

function writeFileSession(
  sessionsDir: string,
  id: string,
  lines: unknown[],
  modifiedAt = new Date(at + 60_000),
) {
  const dir = join(sessionsDir, "sessions", id);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "log.jsonl");
  writeFileSync(
    filePath,
    lines
      .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
      .join("\n"),
  );
  utimesSync(filePath, modifiedAt, modifiedAt);
  writeFileSync(
    join(dir, "meta.json"),
    JSON.stringify({ working_directory: "C:\\work\\FileProject" }),
  );
  return filePath;
}

describe("DevinParser", () => {
  it("registers with the native directory override and platform default", () => {
    expect(getDevinSessionsDir({ DEVIN_SESSIONS_DIR: "  custom  " })).toBe(
      join("custom", "cli"),
    );
    expect(getDevinSessionsDir({})).toBe(
      process.platform === "win32"
        ? join(homedir(), "AppData", "Roaming", "devin", "cli")
        : process.platform === "darwin"
          ? join(homedir(), "Library", "Application Support", "devin", "cli")
          : join(homedir(), ".local", "share", "devin", "cli"),
    );
    expect(getParser("devin")).toBeInstanceOf(DevinParser);
    expect(new DevinParser({ sessionsDir: temp() })).not.toHaveProperty(
      "listSourceFiles",
    );
  });

  it("keeps Devin's fresh input and separate cache counters, deduplicating request nodes", async () => {
    const user = {
      role: "user",
      message_id: "user-1",
      metadata: { created_at: new Date(at - 1000).toISOString() },
    };
    const first = assistant("request-1");
    const { parser } = databaseParser(
      [
        {
          id: "s1",
          working_directory: "C:\\work\\Project",
          last_activity_at: at / 1000,
        },
      ],
      [
        { session_id: "s1", chat_message: user, created_at: at / 1000 },
        { session_id: "s1", chat_message: user, created_at: at / 1000 },
        { session_id: "s1", chat_message: first, created_at: at / 1000 },
        { session_id: "s1", chat_message: first, created_at: at / 1000 },
        {
          session_id: "s1",
          chat_message: assistant("request-2", {
            metrics: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 50,
              cache_creation_tokens: null,
            },
          }),
          created_at: at / 1000,
        },
      ],
    );
    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "devin",
      model: "swe-2-high",
      project: "Project",
      inputTokens: 10,
      outputTokens: 20,
      reasoningTokens: 0,
      cachedTokens: 80,
      cacheCreationTokens: 40,
      totalTokens: 150,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 3,
      totalTokens: 150,
    });
  });

  it("reads file-only sessions, keeps cache-only usage, and marks damaged JSONL partial", async () => {
    const sessionsDir = temp();
    writeFileSession(sessionsDir, "file-session", [
      {
        kind: "node",
        node: {
          message: {
            role: "user",
            message_id: "u1",
            metadata: { created_at: new Date(at - 1000).toISOString() },
          },
        },
      },
      {
        kind: "node",
        node: {
          message: assistant("file-request", {
            metrics: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 70,
              cache_creation_tokens: 5,
            },
          }),
        },
      },
      "{broken",
    ]);
    const result = await new DevinParser({ sessionsDir }).parse();
    expect(result.partial).toBe(true);
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0]).toMatchObject({
      project: "FileProject",
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 70,
      cacheCreationTokens: 5,
      totalTokens: 75,
    });
  });

  it("chooses the newer file store for a session instead of adding both copies", async () => {
    const sessionsDir = temp();
    writeFileSync(join(sessionsDir, "sessions.db"), "test double");
    writeFileSession(sessionsDir, "shared", [
      { kind: "node", node: { message: assistant("file-only") } },
    ]);
    const queryRows = async <TRow>(_path: string, query: string) =>
      (query.includes("FROM sessions")
        ? [
            {
              id: "shared",
              working_directory: "/work/DbProject",
              last_activity_at: at / 1000,
            },
          ]
        : [
            {
              session_id: "shared",
              chat_message: assistant("db-only"),
              created_at: at / 1000,
            },
          ]) as TRow[];
    const result = await new DevinParser({
      sessionsDir,
      queryRows,
    }).parse();
    expect(result.buckets[0]).toMatchObject({
      project: "FileProject",
      inputTokens: 10,
      outputTokens: 20,
      cachedTokens: 30,
      cacheCreationTokens: 40,
      totalTokens: 100,
    });
  });

  it("chooses the newer database store for a session", async () => {
    const sessionsDir = temp();
    writeFileSync(join(sessionsDir, "sessions.db"), "test double");
    writeFileSession(
      sessionsDir,
      "shared",
      [{ kind: "node", node: { message: assistant("file-only") } }],
      new Date(at - 60_000),
    );
    const queryRows = async <TRow>(_path: string, query: string) =>
      (query.includes("FROM sessions")
        ? [
            {
              id: "shared",
              working_directory: "/work/DbProject",
              last_activity_at: (at + 120_000) / 1000,
            },
          ]
        : [
            {
              session_id: "shared",
              chat_message: assistant("db-only"),
              created_at: (at + 120_000) / 1000,
            },
          ]) as TRow[];
    const result = await new DevinParser({
      sessionsDir,
      queryRows,
    }).parse();
    expect(result.buckets[0].project).toBe("DbProject");
    expect(result.buckets[0].totalTokens).toBe(100);
  });

  it("deduplicates a request ID across different database and file sessions", async () => {
    const sessionsDir = temp();
    writeFileSync(join(sessionsDir, "sessions.db"), "test double");
    writeFileSession(sessionsDir, "file-session", [
      { kind: "node", node: { message: assistant("same-request") } },
    ]);
    const queryRows = async <TRow>(_path: string, query: string) =>
      (query.includes("FROM sessions")
        ? [{ id: "db-session", working_directory: "/work/db" }]
        : [
            {
              session_id: "db-session",
              chat_message: assistant("same-request"),
              created_at: at / 1000,
            },
          ]) as TRow[];
    const result = await new DevinParser({
      sessionsDir,
      queryRows,
    }).parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(100);
  });

  it("returns empty for a missing store without querying SQLite", async () => {
    const queryRows = vi.fn();
    const parser = new DevinParser({
      sessionsDir: join(temp(), "missing"),
      queryRows,
    });
    expect(parser.isInstalled()).toBe(false);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
    expect(queryRows).not.toHaveBeenCalled();
  });

  it("marks locked or incompatible databases incomplete", async () => {
    for (const message of [
      "database is locked",
      "no such table: message_nodes",
    ]) {
      const sessionsDir = temp();
      writeFileSync(join(sessionsDir, "sessions.db"), "test double");
      const result = await new DevinParser({
        sessionsDir,
        queryRows: async () => {
          throw new Error(message);
        },
      }).parse();
      expect(result.incomplete).toBe(true);
    }
  });

  it("does not invent usage for messages without request metrics", async () => {
    const { parser } = databaseParser(
      [{ id: "s1", working_directory: "/work/project" }],
      [
        {
          session_id: "s1",
          chat_message: {
            role: "assistant",
            metadata: { created_at: new Date(at).toISOString() },
          },
        },
        {
          session_id: "s1",
          chat_message: assistant("zero", {
            metrics: {
              input_tokens: 0,
              output_tokens: 0,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
            },
          }),
        },
      ],
    );
    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions[0].totalTokens).toBe(0);
  });

  it("uses per-node created_at before session updatedAt, honors meta.json activity clock, and expands ~", async () => {
    expect(getDevinSessionsDir({ DEVIN_SESSIONS_DIR: "~/devin-data" })).toBe(
      join(homedir(), "devin-data", "cli"),
    );

    // DB message without metadata.created_at should use its own node created_at,
    // not the session's later last_activity_at.
    const earlier = Date.UTC(2026, 10, 13, 3, 0, 0);
    const later = Date.UTC(2026, 10, 13, 5, 0, 0);
    const { parser } = databaseParser(
      [
        {
          id: "s1",
          working_directory: "/work/project",
          last_activity_at: later / 1000,
        },
      ],
      [
        {
          session_id: "s1",
          chat_message: assistant("req-earlier", { created_at: undefined }),
          created_at: earlier / 1000,
        },
      ],
    );
    const dbResult = await parser.parse();
    expect(dbResult.buckets[0].bucketStart).toBe("2026-11-13T03:00:00.000Z");

    // Copied file store with newer disk mtime but older meta.json last_activity_at
    // must NOT override a newer DB session.
    const sessionsDir = temp();
    writeFileSync(join(sessionsDir, "sessions.db"), "test double");
    writeFileSession(
      sessionsDir,
      "shared",
      [{ kind: "node", node: { message: assistant("file-old") } }],
      new Date(later + 60_000),
    );
    writeFileSync(
      join(sessionsDir, "sessions", "shared", "meta.json"),
      JSON.stringify({
        working_directory: "C:\\work\\FileProject",
        last_activity_at: earlier / 1000,
      }),
    );
    const result = await new DevinParser({
      sessionsDir,
      queryRows: async <TRow>(_path: string, query: string) =>
        (query.includes("FROM sessions")
          ? [
              {
                id: "shared",
                working_directory: "/work/DbProject",
                last_activity_at: later / 1000,
              },
            ]
          : [
              {
                session_id: "shared",
                chat_message: assistant("db-new"),
                created_at: later / 1000,
              },
            ]) as TRow[],
    }).parse();
    expect(result.buckets[0].project).toBe("DbProject");
  });

  it("updates request metrics for progressive/streaming nodes with the same request_id in the same session", async () => {
    const { parser } = databaseParser(
      [
        {
          id: "s-stream",
          working_directory: "/work/StreamApp",
          last_activity_at: at / 1000,
        },
      ],
      [
        {
          session_id: "s-stream",
          chat_message: {
            role: "user",
            message_id: "u-1",
            metadata: { created_at: new Date(at - 2000).toISOString() },
          },
          created_at: (at - 2000) / 1000,
        },
        // Early streaming node without final metrics
        {
          session_id: "s-stream",
          chat_message: assistant("req-stream-1", {
            metrics: {
              input_tokens: 100,
              output_tokens: 5,
              cache_read_tokens: 0,
              cache_creation_tokens: 0,
            },
          }),
          created_at: at / 1000,
        },
        // Final node with the same request_id and larger cumulative metrics
        {
          session_id: "s-stream",
          chat_message: assistant("req-stream-1", {
            metrics: {
              input_tokens: 100,
              output_tokens: 250,
              cache_read_tokens: 50,
              cache_creation_tokens: 25,
            },
          }),
          created_at: (at + 1000) / 1000,
        },
      ],
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      project: "StreamApp",
      inputTokens: 100,
      outputTokens: 250,
      cachedTokens: 50,
      cacheCreationTokens: 25,
      totalTokens: 425,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 2,
      totalTokens: 425,
    });
  });

  it("never emits 1970-01-01 when session updatedAt is 0 and node timestamps are absent", async () => {
    const { parser } = databaseParser(
      [
        {
          id: "s-no-ts",
          working_directory: "/work/NoTs",
          last_activity_at: 0,
        },
      ],
      [
        {
          session_id: "s-no-ts",
          chat_message: assistant("req-no-ts", { created_at: undefined }),
          created_at: null,
        },
      ],
    );

    const result = await parser.parse();
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toEqual([]);
  });
});
