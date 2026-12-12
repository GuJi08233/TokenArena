import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  expandMothxHome,
  getMothxConfigDir,
  MothxParser,
  resolveMothxStore,
  splitMothxUsage,
} from "./mothx";

const makeTempDir = useTempDirs("tokenarena-mothx-");

function writeJsonl(filePath: string, lines: unknown[]) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, lines.map((line) => JSON.stringify(line)).join("\n"));
}

function writeEventStoreSession(
  sessionDir: string,
  sessionId: string,
  events: Array<Record<string, unknown>>,
  trailingRawLines: unknown[] = [],
) {
  const dir = join(sessionDir, "event-store", sessionId);
  mkdirSync(join(dir, "segments"), { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      active: ["segments/00000000000000000001-00000000000000000001.jsonl"],
    }),
  );
  const framed =
    events.length > 0
      ? [
          {
            kind: "batch_begin",
            batchId: "b_committed",
            seqFrom: 1,
            seqTo: events.length,
            count: events.length,
          },
          ...events.map((ev) => ({ batchId: "b_committed", ...ev })),
          {
            kind: "batch_footer",
            batchId: "b_committed",
            seqFrom: 1,
            seqTo: events.length,
            count: events.length,
          },
          ...trailingRawLines,
        ]
      : trailingRawLines;
  writeJsonl(
    join(dir, "segments", "00000000000000000001-00000000000000000001.jsonl"),
    framed,
  );
}

describe("MothX path & directory resolution", () => {
  it("expands leading ~ and ~/ or ~\\ without altering mid-path tildes or ~otheruser", () => {
    expect(expandMothxHome("~", "/home/alice")).toBe("/home/alice");
    expect(expandMothxHome("~/data/sessions", "/home/alice")).toBe(
      join("/home/alice", "data/sessions"),
    );
    expect(expandMothxHome("~\\mothx\\sessions", "C:\\Users\\Alice")).toBe(
      join("C:\\Users\\Alice", "mothx\\sessions"),
    );
    expect(expandMothxHome("~bob/sessions", "/home/alice")).toBe(
      "~bob/sessions",
    );
    expect(expandMothxHome("/work/foo~bar", "/home/alice")).toBe(
      "/work/foo~bar",
    );
  });

  it("matches MothX native ConfigDir rules and explicit overrides", () => {
    expect(
      getMothxConfigDir(
        { APPDATA: "C:\\Users\\Toni\\AppData\\Roaming" },
        "win32",
        "C:\\Users\\Toni",
      ),
    ).toBe(join("C:\\Users\\Toni\\AppData\\Roaming", "mothx"));
    expect(getMothxConfigDir({}, "linux", "/home/toni")).toBe(
      join("/home/toni", ".mothx"),
    );
    expect(
      getMothxConfigDir(
        {
          TOKEN_ARENA_MOTHX_DIR: "~/custom-mothx",
          MOTHX_DIR: "/ignored",
        },
        "win32",
        "/home/toni",
      ),
    ).toBe(join("/home/toni", "custom-mothx"));
    expect(
      getMothxConfigDir({ MOTHX_DIR: "/opt/mothx" }, "linux", "/home/toni"),
    ).toBe("/opt/mothx");
  });

  it("follows settings.json sessionDir and flags corrupt settings.json as incomplete", () => {
    const root = makeTempDir();
    const customSessions = join(root, "custom-sessions");
    const cfg = join(root, "cfg");
    mkdirSync(customSessions, { recursive: true });
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(customSessions, "sessions.db"), "");
    writeFileSync(
      join(cfg, "settings.json"),
      JSON.stringify({ sessionDir: "../custom-sessions" }),
    );

    const resolved = resolveMothxStore(() => cfg);
    expect(resolved.incomplete).toBe(false);
    expect(resolved.store.dbPath).toBe(join(customSessions, "sessions.db"));

    writeFileSync(join(cfg, "settings.json"), "{broken-json");
    expect(resolveMothxStore(() => cfg).incomplete).toBe(true);
  });
});

describe("splitMothxUsage", () => {
  it("splits OpenAI Chat cached tokens out of prompt input without double counting", () => {
    expect(
      splitMothxUsage({
        rawInput: 3860,
        rawOutput: 1,
        reportedTotal: 3861,
        protocol: "openai-chat",
        cacheRead: 2137,
        cacheWrite: 0,
      }),
    ).toEqual({
      inputTokens: 1723,
      outputTokens: 1,
      reasoningTokens: 0,
      cachedTokens: 2137,
      cacheCreationTokens: 0,
    });
  });

  it("splits OpenAI Responses reasoning out of output and cacheRead out of input", () => {
    expect(
      splitMothxUsage({
        rawInput: 2000,
        rawOutput: 500,
        reportedTotal: 2500,
        protocol: "openai-responses",
        cacheRead: 1000,
        reasoning: 300,
      }),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 300,
      cachedTokens: 1000,
      cacheCreationTokens: 0,
    });
  });

  it("keeps Google Gemini cacheRead inside input and thoughts reasoning disjoint even when reasoning > cacheRead or stats-only", () => {
    expect(
      splitMothxUsage({
        rawInput: 1000,
        rawOutput: 200,
        reportedTotal: 1700,
        protocol: "google",
        cacheRead: 100,
        reasoning: 500,
      }),
    ).toEqual({
      inputTokens: 900,
      outputTokens: 200,
      reasoningTokens: 500,
      cachedTokens: 100,
      cacheCreationTokens: 0,
    });

    // Stats-only Google turn without transcript enrichment recovers reasoning from reportedTotal
    expect(
      splitMothxUsage({
        rawInput: 1000,
        rawOutput: 200,
        reportedTotal: 1700,
        protocol: "google",
      }),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 500,
      cachedTokens: 0,
      cacheCreationTokens: 0,
    });
  });

  it("keeps Anthropic uncached input separate from cacheRead and cacheWrite and conserves unsplit stats-only totals", () => {
    expect(
      splitMothxUsage({
        rawInput: 1000,
        rawOutput: 200,
        reportedTotal: 6500,
        protocol: "anthropic",
        cacheRead: 5000,
        cacheWrite: 300,
      }),
    ).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 0,
      cachedTokens: 5000,
      cacheCreationTokens: 300,
    });

    expect(
      splitMothxUsage({
        rawInput: 1000,
        rawOutput: 200,
        reportedTotal: 6500,
        protocol: "anthropic",
      }),
    ).toEqual({
      inputTokens: 6300,
      outputTokens: 200,
      reasoningTokens: 0,
      cachedTokens: 0,
      cacheCreationTokens: 0,
    });
  });
});

describe("MothxParser", () => {
  it("reconciles request_stats with EventStore enrichment, preserves deleted sessions & headless -P final turns, and skips fork seeds", async () => {
    const configDir = makeTempDir();
    const sessionDir = join(configDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "sessions.db"), "");

    writeEventStoreSession(sessionDir, "s-headless", [
      {
        kind: "event",
        seq: 1,
        sessionId: "s-headless",
        runId: "cli_1",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-04T18:00:00.000Z",
          message: {
            role: "user",
            content: "analyze",
            timestamp: "2026-12-04T18:00:00.000Z",
          },
        },
      },
      {
        kind: "event",
        seq: 2,
        sessionId: "s-headless",
        runId: "cli_1",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-04T18:00:10.005Z",
          message: {
            role: "assistant",
            timestamp: "2026-12-04T18:00:10.005Z",
            usage: {
              input: 5000,
              output: 200,
              cacheRead: 2000,
              cacheWrite: 0,
              totalTokens: 5200,
            },
          },
        },
      },
      {
        kind: "event",
        seq: 3,
        sessionId: "s-headless",
        runId: "cli_1",
        eventKind: "turn_end",
        payload: {
          type: "turn_end",
          timestamp: "2026-12-04T18:02:00.000Z",
          status: "completed",
        },
      },
    ]);

    writeEventStoreSession(sessionDir, "s-fork", [
      {
        kind: "event",
        seq: 1,
        sessionId: "s-fork",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-04T18:00:00.000Z",
          message: {
            role: "user",
            content: "copied prompt",
            timestamp: "2026-12-04T18:00:00.000Z",
          },
        },
      },
      {
        kind: "event",
        seq: 2,
        sessionId: "s-fork",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-04T18:00:10.005Z",
          message: {
            role: "assistant",
            timestamp: "2026-12-04T18:00:10.005Z",
            usage: {
              input: 5000,
              output: 200,
              cacheRead: 2000,
              cacheWrite: 0,
              totalTokens: 5200,
            },
          },
        },
      },
      {
        kind: "event",
        seq: 3,
        sessionId: "s-fork",
        runId: "tui_fork",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-04T18:10:00.000Z",
          message: {
            role: "user",
            content: "new branch question",
            timestamp: "2026-12-04T18:10:00.000Z",
          },
        },
      },
      {
        kind: "event",
        seq: 4,
        sessionId: "s-fork",
        runId: "tui_fork",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-04T18:10:08.012Z",
          message: {
            role: "assistant",
            timestamp: "2026-12-04T18:10:08.012Z",
            usage: {
              input: 5000,
              output: 200,
              cacheRead: 4500,
              cacheWrite: 0,
              totalTokens: 5200,
            },
          },
        },
      },
    ]);

    const parser = new MothxParser(
      () => configDir,
      async <TRow>(_dbPath: string, query: string): Promise<TRow[]> => {
        if (query.includes("sqlite_master")) {
          return [
            { name: "sessions" },
            { name: "session_runs" },
            { name: "request_stats" },
          ] as TRow[];
        }
        if (query.includes("FROM sessions")) {
          return [
            {
              id: "s-headless",
              cwd: "D:\\Language\\Python\\Satima\\SatimaV5.1",
              timestamp: "2026-12-04T18:00:00Z",
              seedLength: 0,
              contentStore: "event_store",
            },
            {
              id: "s-fork",
              cwd: "D:\\Language\\Python\\Satima\\SatimaV5.1",
              timestamp: "2026-12-04T18:09:59Z",
              seedLength: 2,
              contentStore: "event_store",
            },
          ] as TRow[];
        }
        if (query.includes("FROM request_stats")) {
          return [
            {
              id: 1,
              timestamp: "2026-11-25T15:00:00.000Z",
              sessionId: "s-deleted",
              protocol: "openai-chat",
              model: "anti-sb/deepseek-v4.1-1017-red",
              inputTokens: 4000,
              outputTokens: 100,
              totalTokens: 4100,
              durationMs: 3200,
            },
            {
              id: 2,
              timestamp: "2026-12-04T18:00:10.015Z",
              sessionId: "s-headless",
              protocol: "openai-chat",
              model: "imported-3/gpt-6-astra",
              inputTokens: 5000,
              outputTokens: 200,
              totalTokens: 5200,
              durationMs: 9900,
            },
            {
              id: 3,
              timestamp: "2026-12-04T18:01:59.990Z",
              sessionId: "s-headless",
              protocol: "openai-chat",
              model: "imported-3/gpt-6-astra",
              inputTokens: 6000,
              outputTokens: 500,
              totalTokens: 6500,
              durationMs: 45000,
            },
            {
              id: 4,
              timestamp: "2026-12-04T18:10:08.020Z",
              sessionId: "s-fork",
              protocol: "openai-chat",
              model: "chatflowsai/claude-opus-5-5",
              inputTokens: 5000,
              outputTokens: 200,
              totalTokens: 5200,
              durationMs: 8000,
            },
          ] as TRow[];
        }
        return [] as TRow[];
      },
    );

    expect(parser.isInstalled()).toBe(true);
    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(3);

    expect(
      result.buckets.find((b) => b.model === "anti-sb/deepseek-v4.1-1017-red"),
    ).toMatchObject({
      source: "mothx",
      project: "unknown",
      inputTokens: 4000,
      outputTokens: 100,
      cachedTokens: 0,
      totalTokens: 4100,
    });

    expect(
      result.buckets.find((b) => b.model === "imported-3/gpt-6-astra"),
    ).toMatchObject({
      source: "mothx",
      project: "SatimaV5.1",
      inputTokens: 9000,
      cachedTokens: 2000,
      outputTokens: 700,
      totalTokens: 11700,
    });

    expect(
      result.buckets.find((b) => b.model === "chatflowsai/claude-opus-5-5"),
    ).toMatchObject({
      source: "mothx",
      project: "SatimaV5.1",
      inputTokens: 500,
      cachedTokens: 4500,
      outputTokens: 200,
      totalTokens: 5200,
    });

    expect(result.sessions).toHaveLength(2);
  });

  it("respects session_runs model binding and minimum-delta pairing across identical-count turns", async () => {
    const configDir = makeTempDir();
    const sessionDir = join(configDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "sessions.db"), "");

    writeEventStoreSession(sessionDir, "s-multi", [
      {
        kind: "event",
        seq: 1,
        sessionId: "s-multi",
        runId: "run_a",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-05T12:00:49.000Z",
          message: {
            role: "assistant",
            usage: {
              input: 100,
              output: 20,
              cacheRead: 80,
              cacheWrite: 0,
              totalTokens: 120,
            },
          },
        },
      },
      {
        kind: "event",
        seq: 2,
        sessionId: "s-multi",
        runId: "run_b",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-05T12:01:40.000Z",
          message: {
            role: "assistant",
            usage: {
              input: 100,
              output: 20,
              cacheRead: 30,
              cacheWrite: 0,
              totalTokens: 120,
            },
          },
        },
      },
    ]);

    const parser = new MothxParser(
      () => configDir,
      async <TRow>(_dbPath: string, query: string): Promise<TRow[]> => {
        if (query.includes("sqlite_master")) {
          return [
            { name: "sessions" },
            { name: "session_runs" },
            { name: "request_stats" },
          ] as TRow[];
        }
        if (query.includes("FROM sessions")) {
          return [
            {
              id: "s-multi",
              cwd: "/work/app",
              timestamp: "2026-12-05T12:00:00Z",
              seedLength: 0,
              contentStore: "event_store",
            },
          ] as TRow[];
        }
        if (query.includes("FROM session_runs")) {
          return [
            {
              id: "run_a",
              sessionId: "s-multi",
              workDir: "/work/app",
              model: "model-a",
            },
            {
              id: "run_b",
              sessionId: "s-multi",
              workDir: "/work/app",
              model: "model-b",
            },
          ] as TRow[];
        }
        if (query.includes("FROM request_stats")) {
          return [
            {
              id: 1,
              timestamp: "2026-12-05T12:00:00.000Z",
              sessionId: "s-multi",
              protocol: "openai-chat",
              model: "model-a",
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
              durationMs: 1000,
            },
            {
              id: 2,
              timestamp: "2026-12-05T12:00:50.000Z",
              sessionId: "s-multi",
              protocol: "openai-chat",
              model: "model-b",
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
              durationMs: 1000,
            },
          ] as TRow[];
        }
        return [] as TRow[];
      },
    );

    const result = await parser.parse();
    expect(result.buckets.find((b) => b.model === "model-a")).toMatchObject({
      inputTokens: 20,
      cachedTokens: 80,
    });
    expect(result.buckets.find((b) => b.model === "model-b")).toMatchObject({
      inputTokens: 70,
      cachedTokens: 30,
    });
  });

  it("enriches from legacy SQLite entries (including header cwd fallback) and flags missing request_stats or DB errors as incomplete", async () => {
    const configDir = makeTempDir();
    const sessionDir = join(configDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "sessions.db"), "");

    const parser = new MothxParser(
      () => configDir,
      async <TRow>(_dbPath: string, query: string): Promise<TRow[]> => {
        if (query.includes("sqlite_master")) {
          return [
            { name: "sessions" },
            { name: "entries" },
            { name: "request_stats" },
          ] as TRow[];
        }
        if (query.includes("FROM sessions")) {
          return [
            {
              id: "s-sqlite",
              cwd: "",
              timestamp: "2026-11-01T10:00:00Z",
              seedLength: 2,
              contentStore: "sqlite",
            },
          ] as TRow[];
        }
        if (query.includes("FROM entries")) {
          return [
            {
              seq: 10,
              sessionId: "s-sqlite",
              type: "session",
              timestamp: "2026-11-01T10:00:00Z",
              data: JSON.stringify({ type: "session", cwd: "/work/legacy" }),
            },
            {
              seq: 11,
              sessionId: "s-sqlite",
              type: "message",
              timestamp: "2026-11-01T10:00:02Z",
              data: JSON.stringify({
                role: "assistant",
                usage: { input: 300, output: 50, cacheRead: 999 },
              }),
            },
            {
              seq: 12,
              sessionId: "s-sqlite",
              type: "message",
              timestamp: "2026-11-01T10:05:00Z",
              data: JSON.stringify({ role: "user", content: "hello" }),
            },
            {
              seq: 13,
              sessionId: "s-sqlite",
              type: "message",
              timestamp: "2026-11-01T10:05:04Z",
              data: JSON.stringify({
                message: {
                  role: "assistant",
                  usage: {
                    input: 300,
                    output: 50,
                    cacheRead: 700,
                    cacheWrite: 100,
                    totalTokens: 1150,
                  },
                },
              }),
            },
          ] as TRow[];
        }
        if (query.includes("FROM request_stats")) {
          return [
            {
              id: 1,
              timestamp: "2026-11-01T10:05:04.010Z",
              sessionId: "s-sqlite",
              protocol: "anthropic",
              model: "anthropic/claude-sonnet-4-5",
              inputTokens: 300,
              outputTokens: 50,
              totalTokens: 1150,
              durationMs: 4000,
            },
          ] as TRow[];
        }
        return [] as TRow[];
      },
    );

    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "mothx",
      model: "anthropic/claude-sonnet-4-5",
      project: "legacy",
      inputTokens: 300,
      cachedTokens: 700,
      cacheCreationTokens: 100,
      outputTokens: 50,
      totalTokens: 1150,
    });

    const missingStatsParser = new MothxParser(
      () => configDir,
      async <TRow>(_dbPath: string, query: string): Promise<TRow[]> =>
        query.includes("sqlite_master")
          ? ([{ name: "sessions" }] as TRow[])
          : ([] as TRow[]),
    );
    expect((await missingStatsParser.parse()).incomplete).toBe(true);
  });

  it("ignores uncommitted EventStore crash-tail batches without batch_footer and rejects escaping manifest paths", async () => {
    const configDir = makeTempDir();
    const sessionDir = join(configDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "sessions.db"), "");

    writeEventStoreSession(
      sessionDir,
      "s-tail",
      [
        {
          kind: "event",
          seq: 1,
          sessionId: "s-tail",
          eventKind: "message",
          payload: {
            type: "message",
            timestamp: "2026-12-06T10:00:00Z",
            message: { role: "user", content: "ok" },
          },
        },
      ],
      [
        { kind: "batch_begin", batchId: "b_torn", seqFrom: 2, seqTo: 2 },
        {
          kind: "event",
          batchId: "b_torn",
          seq: 2,
          sessionId: "s-tail",
          eventKind: "message",
          payload: {
            type: "message",
            timestamp: "2026-12-06T10:00:05Z",
            message: {
              role: "assistant",
              usage: { input: 100, output: 10, cacheRead: 90 },
            },
          },
        },
      ],
    );

    const queryRows = async <TRow>(
      _dbPath: string,
      query: string,
    ): Promise<TRow[]> => {
      if (query.includes("sqlite_master")) {
        return [{ name: "sessions" }, { name: "request_stats" }] as TRow[];
      }
      if (query.includes("FROM sessions")) {
        return [
          {
            id: "s-tail",
            cwd: "/work/demo",
            timestamp: "2026-12-06T10:00:00Z",
            seedLength: 0,
            contentStore: "event_store",
          },
        ] as TRow[];
      }
      if (query.includes("FROM request_stats")) {
        return [
          {
            id: 1,
            timestamp: "2026-12-06T10:00:05.005Z",
            sessionId: "s-tail",
            protocol: "openai-chat",
            model: "gpt-6.1-sol",
            inputTokens: 100,
            outputTokens: 10,
            totalTokens: 110,
            durationMs: 500,
          },
        ] as TRow[];
      }
      return [] as TRow[];
    };

    const parser = new MothxParser(() => configDir, queryRows);
    const tailRes = await parser.parse();
    // Torn uncommitted batch seq=2 is ignored (messageCount stays 1, cacheRead not taken from torn event)
    expect(tailRes.sessions[0]?.messageCount).toBe(1);
    expect(tailRes.buckets[0]).toMatchObject({
      inputTokens: 100,
      cachedTokens: 0,
    });

    writeFileSync(
      join(sessionDir, "event-store", "s-tail", "manifest.json"),
      JSON.stringify({ schemaVersion: 1, active: ["../../outside.jsonl"] }),
    );
    expect(parser.listCacheInputs()).toBeNull();
    expect((await parser.parse()).incomplete).toBe(true);
  });
});
