import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { getMcodeDbPath, McodeParser } from "./mcode";

const makeTempDir = useTempDirs();
const TIMESTAMP = 1774519200000;

function fixtureParser(rows: unknown[], sessionRows: unknown[] = []) {
  const dbPath = join(makeTempDir("tokenarena-mcode-"), "runtime-state.sqlite");
  writeFileSync(dbPath, "");
  return new McodeParser({
    dbPath,
    queryRows: async <TRow>(_path: string, query: string) =>
      (query.includes("FROM local_runtime_token_usage")
        ? rows
        : sessionRows) as TRow[],
  });
}

function writeJsonl(
  dataDir: string,
  sessionDirectory: string,
  fileName: string,
  records: unknown[],
): string {
  const directory = join(
    dataDir,
    "v2",
    "sessions",
    "2026",
    "12",
    "02",
    sessionDirectory,
  );
  mkdirSync(directory, { recursive: true });
  const filePath = join(directory, fileName);
  writeFileSync(
    filePath,
    `${records
      .map((record) =>
        typeof record === "string" ? record : JSON.stringify(record),
      )
      .join("\n")}\n`,
  );
  return filePath;
}

function assistantRecord(
  options: {
    id?: string;
    timestamp?: number;
    model?: string;
    usage?: Record<string, unknown>;
    content?: unknown;
  } = {},
) {
  const {
    id = "msg-1",
    timestamp = TIMESTAMP,
    model = "MiniMax-M3",
    usage = { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
    content = [],
  } = options;
  return {
    message_id: id,
    turn_id: `turn-${id}`,
    message: {
      role: "assistant",
      timestamp,
      model,
      usage,
      content,
    },
  };
}

function sessionHash(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
}

function createSqlite(dataDir: string): string {
  const dbPath = join(dataDir, "v2", "sqlite", "runtime-state.sqlite");
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, "");
  return dbPath;
}

describe("McodeParser", () => {
  it("uses MiniMax's native data-directory precedence without sharing MiMoCode storage", () => {
    expect(getMcodeDbPath({})).toBe(
      join(homedir(), ".minimax", "v2", "sqlite", "runtime-state.sqlite"),
    );
    expect(
      getMcodeDbPath({
        MINIMAX_DATA_DIR: "  custom  ",
        MAVIS_DATA_DIR: "legacy",
      }),
    ).toBe(join("custom", "v2", "sqlite", "runtime-state.sqlite"));
    expect(
      getMcodeDbPath({ MINIMAX_DATA_DIR: " ", MAVIS_DATA_DIR: "legacy" }),
    ).toBe(join("legacy", "v2", "sqlite", "runtime-state.sqlite"));
  });

  it("preserves separate native counters and remaining model namespaces", async () => {
    const row = {
      id: 1,
      sessionId: "s1",
      model: "custom_provider:router/vendor/model",
      timestamp: TIMESTAMP,
      inputTokens: 10,
      outputTokens: 20,
      reasoningTokens: 3,
      cachedTokens: 40,
      cacheCreationTokens: 5,
    };
    const parser = fixtureParser(
      [row, row, { ...row, id: 2 }],
      [{ sessionId: "s1", directory: "C:\\work\\project" }],
    );
    const result = await parser.parse();
    expect(parser.tool).toMatchObject({ id: "mcode", name: "MiniMax Code" });
    expect(result.buckets[0]).toMatchObject({
      source: "mcode",
      model: "vendor/model",
      project: "project",
      inputTokens: 20,
      outputTokens: 40,
      reasoningTokens: 6,
      cachedTokens: 80,
      cacheCreationTokens: 10,
      totalTokens: 156,
    });
    expect(result.sessions[0]).toMatchObject({
      cacheCreationTokens: 10,
      totalTokens: 156,
    });
  });

  it("keeps cache-only rows and ignores empty or invalidly dated rows", async () => {
    const row = {
      id: 1,
      sessionId: "s",
      model: null,
      timestamp: TIMESTAMP,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 50,
    };
    const result = await fixtureParser([
      row,
      { ...row, id: 2, cacheCreationTokens: 0 },
      { ...row, id: 3, timestamp: "invalid" },
    ]).parse();
    expect(result.buckets[0]).toMatchObject({
      model: "unknown",
      cacheCreationTokens: 50,
      totalTokens: 50,
    });
  });

  it("does not query a missing database", async () => {
    const queryRows = vi.fn();
    const parser = new McodeParser({
      dbPath: join(makeTempDir(), "missing.sqlite"),
      queryRows,
    });
    expect(parser.isInstalled()).toBe(false);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
    expect(queryRows).not.toHaveBeenCalled();
  });

  it.each([
    "database is locked",
    "database disk image is malformed",
    "no such column: input_tokens",
    "no such table: local_runtime_sessions",
  ])("does not fall back to JSONL when SQLite fails with %s", async (message) => {
    const dataDir = makeTempDir("tokenarena-mcode-unreadable-");
    createSqlite(dataDir);
    writeJsonl(dataDir, "session_a", "messages.jsonl", [assistantRecord()]);
    const queryRows = vi.fn(async () => {
      throw new Error(message);
    });
    const parser = new McodeParser({ dataDir, queryRows });

    expect(await parser.parse()).toEqual({
      buckets: [],
      sessions: [],
      incomplete: true,
    });
    expect(queryRows).toHaveBeenCalledTimes(1);
  });

  it("marks unreadable session metadata incomplete instead of silently enabling rebuild", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-meta-locked-");
    createSqlite(dataDir);
    writeJsonl(dataDir, "session_a", "messages.jsonl", [assistantRecord()]);
    const result = await new McodeParser({
      dataDir,
      queryRows: async <TRow>(_path: string, query: string) => {
        if (query.includes("FROM local_runtime_sessions"))
          throw new Error("database is locked");
        return [] as TRow[];
      },
    }).parse();
    expect(result).toEqual({ buckets: [], sessions: [], incomplete: true });
  });

  it("uses JSONL as the complete fallback when SQLite is absent", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-jsonl-");
    writeJsonl(dataDir, "session_a", "messages.jsonl", [
      assistantRecord({
        model: "custom_provider:router/vendor/model",
        usage: {
          input: 10,
          output: 20,
          reasoning: 3,
          cacheRead: 40,
          cacheWrite: 5,
        },
      }),
    ]);
    const parser = new McodeParser({ dataDir });

    expect(parser.isInstalled()).toBe(true);
    expect("listSourceFiles" in parser).toBe(false);
    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0]).toMatchObject({
      source: "mcode",
      model: "vendor/model",
      project: "unknown",
      inputTokens: 10,
      outputTokens: 20,
      reasoningTokens: 3,
      cachedTokens: 40,
      cacheCreationTokens: 5,
      totalTokens: 78,
    });
    expect(result.sessions[0]).toMatchObject({
      sessionHash: sessionHash("session_a"),
      totalTokens: 78,
    });
  });

  it("decodes padded and unpadded standard and URL-safe base64 session directories", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-base64-");
    const sessionId = "session~~~";
    const standard = Buffer.from(sessionId).toString("base64");
    const urlSafe = Buffer.from(sessionId).toString("base64url");
    const variants = [
      standard,
      standard.replace(/=+$/, ""),
      urlSafe,
      urlSafe.replace(/=+$/, ""),
    ];

    for (const [index, encoded] of variants.entries()) {
      writeJsonl(
        dataDir,
        `prefix-session_decoy-session_${encoded}`,
        `messages-${index}.jsonl`,
        [
          assistantRecord({
            id: `msg-${index}`,
            usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
          }),
        ],
      );
    }

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(4);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].sessionHash).toBe(sessionHash(sessionId));
  });

  it("URL-decodes a session directory before trying base64 variants", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-url-base64-");
    const sessionId = "url-session";
    const encoded = encodeURIComponent(
      Buffer.from(sessionId).toString("base64"),
    );
    writeJsonl(dataDir, `x-session_${encoded}`, "messages.jsonl", [
      assistantRecord(),
    ]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.sessions[0].sessionHash).toBe(sessionHash(sessionId));
  });

  it("falls back to the encoded session string when base64 decoding fails", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-bad-base64-");
    writeJsonl(dataDir, "x-session_not_base64!", "messages.jsonl", [
      assistantRecord(),
    ]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.sessions[0].sessionHash).toBe(sessionHash("not_base64!"));
  });

  it("deduplicates JSONL by session and message id without merging sessions", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-dedup-");
    const shared = assistantRecord({
      id: "shared-message",
      usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    writeJsonl(dataDir, "session_a", "messages.jsonl", [shared]);
    writeJsonl(dataDir, "session_a", "messages-copy.jsonl", [shared]);
    writeJsonl(dataDir, "session_b", "messages.jsonl", [shared]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.buckets[0].totalTokens).toBe(2);
    expect(result.sessions).toHaveLength(2);
  });

  it("uses a full semantic fingerprint for id-less JSONL records", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-fingerprint-");
    const first = {
      turn_id: "turn-1",
      message: {
        role: "assistant",
        timestamp: TIMESTAMP,
        model: "MiniMax-M3",
        usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 },
        content: [{ type: "text", text: "same" }],
      },
    };
    const reordered = {
      message: {
        content: [{ type: "text", text: "same" }],
        usage: { cacheWrite: 0, cacheRead: 0, output: 0, input: 1 },
        model: "MiniMax-M3",
        timestamp: TIMESTAMP,
        role: "assistant",
      },
      turn_id: "turn-1",
    };
    const different = {
      ...first,
      message: {
        ...first.message,
        content: [{ type: "text", text: "different" }],
      },
    };
    writeJsonl(dataDir, "session_a", "messages.jsonl", [
      first,
      reordered,
      different,
    ]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.buckets[0].totalTokens).toBe(2);
    expect(result.sessions[0].messageCount).toBe(2);
  });

  it("matches MiniMax's total-only usage fallback and ignores non-usage records", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-usage-shape-");
    writeJsonl(dataDir, "session_a", "messages.jsonl", [
      assistantRecord({ id: "total-only", usage: { total_tokens: 7 } }),
      assistantRecord({
        id: "zero",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
      assistantRecord({ id: "bad-time", timestamp: Number.NaN }),
      {
        message_id: "user",
        turn_id: "turn-user",
        message: { role: "user", timestamp: TIMESTAMP, content: "hello" },
      },
      {
        message_id: "no-usage",
        turn_id: "turn-no-usage",
        message: { role: "assistant", timestamp: TIMESTAMP, content: [] },
      },
    ]);
    writeJsonl(dataDir, "session_a", "other.jsonl", [
      assistantRecord({ id: "x" }),
    ]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0]).toMatchObject({ inputTokens: 7, totalTokens: 7 });
    expect(result.sessions[0].messageCount).toBe(1);
  });

  it("falls back to JSONL only for the explicit missing usage table", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-old-schema-");
    createSqlite(dataDir);
    writeJsonl(dataDir, "session_a", "messages.jsonl", [assistantRecord()]);
    const queryRows = vi.fn(async () => {
      throw new Error("SqliteError: no such table: local_runtime_token_usage");
    });

    const result = await new McodeParser({ dataDir, queryRows }).parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(100);
    expect(queryRows).toHaveBeenCalledTimes(1);
  });

  it("marks an old SQLite schema incomplete when no JSONL fallback exists", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-old-schema-empty-");
    createSqlite(dataDir);
    const queryRows = vi.fn(async () => {
      throw new Error("SqliteError: no such table: local_runtime_token_usage");
    });

    const result = await new McodeParser({ dataDir, queryRows }).parse();
    expect(result).toEqual({ buckets: [], sessions: [], incomplete: true });
    expect(queryRows).toHaveBeenCalledTimes(1);
  });

  it("marks an empty readable SQLite ledger incomplete when JSONL has data", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-empty-db-");
    createSqlite(dataDir);
    writeJsonl(dataDir, "session_a", "messages.jsonl", [assistantRecord()]);
    const parser = new McodeParser({
      dataDir,
      queryRows: async <TRow>() => [] as TRow[],
    });

    expect(await parser.parse()).toEqual({
      buckets: [],
      sessions: [],
      incomplete: true,
    });
  });

  it("returns empty success when both readable ledgers are empty", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-both-empty-");
    createSqlite(dataDir);
    mkdirSync(join(dataDir, "v2", "sessions"), { recursive: true });
    const parser = new McodeParser({
      dataDir,
      queryRows: async <TRow>() => [] as TRow[],
    });

    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
  });

  it("keeps non-empty SQLite exclusive instead of adding JSONL history", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-exclusive-");
    createSqlite(dataDir);
    writeJsonl(dataDir, "session_a", "messages.jsonl", [assistantRecord()]);
    const row = {
      id: 1,
      sessionId: "sqlite-session",
      model: "MiniMax-M3",
      timestamp: TIMESTAMP,
      inputTokens: 5,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
    };
    const parser = new McodeParser({
      dataDir,
      queryRows: async <TRow>(_path: string, query: string) =>
        (query.includes("FROM local_runtime_token_usage")
          ? [row]
          : []) as TRow[],
    });

    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(5);
    expect(result.sessions[0].sessionHash).toBe(sessionHash("sqlite-session"));
  });

  it("does not let corrupt JSONL affect a non-empty SQLite ledger", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-sqlite-wins-");
    createSqlite(dataDir);
    writeJsonl(dataDir, "session_a", "messages.jsonl", ["{broken json"]);
    const row = {
      id: 1,
      sessionId: "sqlite-session",
      model: "MiniMax-M3",
      timestamp: TIMESTAMP,
      inputTokens: 5,
      outputTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
    };
    const parser = new McodeParser({
      dataDir,
      queryRows: async <TRow>(_path: string, query: string) =>
        (query.includes("FROM local_runtime_token_usage")
          ? [row]
          : []) as TRow[],
    });

    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(5);
  });

  it("marks corrupt JSONL incomplete rather than partial when it is the only ledger", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-corrupt-jsonl-");
    writeJsonl(dataDir, "session_a", "messages.jsonl", [
      assistantRecord(),
      "{broken json",
    ]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.incomplete).toBe(true);
    expect(result.partial).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(100);
  });

  it("marks structurally invalid JSONL records incomplete", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-invalid-record-");
    writeJsonl(dataDir, "session_a", "messages.jsonl", [
      null,
      [],
      { message_id: "broken", message: "not-an-object" },
    ]);

    expect(await new McodeParser({ dataDir }).parse()).toEqual({
      buckets: [],
      sessions: [],
      incomplete: true,
    });
  });

  it.skipIf(Number(process.versions.node.split(".")[0]) < 22)(
    "reads a synthetic native SQLite projection",
    async () => {
      const sqliteModule = "node:sqlite";
      const { DatabaseSync } = await import(sqliteModule);
      const dbPath = join(
        makeTempDir("tokenarena-mcode-sql-"),
        "runtime-state.sqlite",
      );
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`CREATE TABLE local_runtime_token_usage (
        id INTEGER PRIMARY KEY, session_id TEXT, model TEXT, ts INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER,
        cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost_usd REAL);
        INSERT INTO local_runtime_token_usage VALUES
        (1, 's1', 'custom_provider:test/model', 1774519200000, 10, 20, 3, 40, 5, 0);`);
      } finally {
        db.close();
      }
      const result = await new McodeParser({ dbPath }).parse();
      expect(result.incomplete).toBeUndefined();
      expect(result.buckets[0]).toMatchObject({
        model: "model",
        inputTokens: 10,
        outputTokens: 20,
        reasoningTokens: 3,
        cachedTokens: 40,
        cacheCreationTokens: 5,
        totalTokens: 78,
      });
    },
  );

  it("does not double-count pure-cache or pure-reasoning JSONL records when total_tokens is present", async () => {
    const dataDir = makeTempDir("tokenarena-mcode-pure-cache-");
    writeJsonl(dataDir, "session_a", "messages.jsonl", [
      assistantRecord({
        id: "pure-cache",
        usage: { input: 0, output: 0, cacheRead: 5000, total_tokens: 5000 },
      }),
      assistantRecord({
        id: "pure-reasoning",
        usage: { input: 0, output: 0, reasoning: 300, total_tokens: 300 },
      }),
    ]);

    const result = await new McodeParser({ dataDir }).parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 300,
      cachedTokens: 5000,
      totalTokens: 5300,
    });
  });

  it("handles SQLite rows with null sessionId and rejects 0/empty timestamps without crashing", async () => {
    const result = await fixtureParser([
      {
        id: 1,
        sessionId: null,
        model: "MiniMax-M3",
        timestamp: TIMESTAMP,
        inputTokens: 40,
        outputTokens: 10,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
      },
      {
        id: 2,
        sessionId: "s-zero-ts",
        model: "MiniMax-M3",
        timestamp: 0,
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
      },
      {
        id: 3,
        sessionId: "s-empty-ts",
        model: "MiniMax-M3",
        timestamp: "",
        inputTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
        cachedTokens: 0,
        cacheCreationTokens: 0,
      },
    ]).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 50,
    });
    expect(result.sessions).toEqual([]);
  });
});
