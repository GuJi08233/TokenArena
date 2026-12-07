import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { getOpenMausBotDataDir, OpenMausBotParser } from "./openmausbot";
import { getParser } from "./registry";

const temp = useTempDirs("tokenarena-openmausbot-");
const at = Date.UTC(2026, 10, 13, 4, 10, 0);

function usage(overrides: Record<string, unknown> = {}) {
  return {
    threadId: "s1",
    driverKind: "openai-compat",
    model: "api-model",
    input: 100,
    output: 10,
    cachedInput: 20,
    cacheWrite: 5,
    at: new Date(at + 500).toISOString(),
    ...overrides,
  };
}

function fixture(
  options: {
    messages?: Record<string, unknown>[];
    bots?: unknown;
    usage?: unknown[];
    rawUsage?: string;
    missingBots?: boolean;
    missingUsage?: boolean;
  } = {},
) {
  const dataDir = temp();
  writeFileSync(join(dataDir, "messages.db"), "test double");
  if (!options.missingBots) {
    writeFileSync(
      join(dataDir, "bots.json"),
      typeof options.bots === "string"
        ? options.bots
        : JSON.stringify(
            options.bots ?? [
              {
                cwd: "/work/BotFallback",
                tasks: [
                  {
                    threadId: "s1",
                    title: "Conversation",
                    cwd: "C:\\work\\Project",
                  },
                ],
              },
            ],
          ),
    );
  }
  if (!options.missingUsage) {
    mkdirSync(join(dataDir, "usage"), { recursive: true });
    writeFileSync(
      join(dataDir, "usage", "2026-11.jsonl"),
      options.rawUsage ??
        (options.usage ?? []).map((row) => JSON.stringify(row)).join("\n"),
    );
  }
  const queryRows = vi.fn(async () => options.messages ?? []);
  return {
    parser: new OpenMausBotParser({
      dataDir,
      queryRows: async <T>() => (await queryRows()) as T[],
    }),
    queryRows,
  };
}

function textMessage(
  id: string,
  role: string,
  timestamp: number,
  turnId = "turn-1",
) {
  return {
    id,
    thread_id: "s1",
    at: timestamp,
    role,
    kind: "text",
    text: role === "user" ? "Hello" : "Reply",
    json: JSON.stringify({ turnId }),
  };
}

describe("OpenMausBotParser", () => {
  it("registers with the data-directory override and no active-DB cache list", () => {
    expect(getOpenMausBotDataDir({ OMB_DATA_DIR: "  custom  " })).toBe(
      "custom",
    );
    expect(getOpenMausBotDataDir({ OMB_DATA_DIR: "~/omb" })).toBe(
      join(homedir(), "omb"),
    );
    expect(getOpenMausBotDataDir({})).toBe(join(homedir(), ".openmausbot"));
    expect(getParser("openmausbot")).toBeInstanceOf(OpenMausBotParser);
    expect(new OpenMausBotParser({ dataDir: temp() })).not.toHaveProperty(
      "listSourceFiles",
    );
  });

  it("counts only the API-driver whitelist and splits inclusive input", async () => {
    const apiDrivers = [
      "cerebras",
      "greenference",
      "modelgo",
      "grok",
      "groq",
      "meta",
      "minimax",
      "mistral",
      "openai-compat",
    ];
    const cliDrivers = ["claudeAgent", "codex", "pi", "unknown"];
    const { parser } = fixture({
      messages: [
        textMessage("u1", "user", at),
        textMessage("b1", "bot", at + 1000),
      ],
      usage: [
        ...apiDrivers.map((driverKind) => usage({ driverKind })),
        ...cliDrivers.map((driverKind) =>
          usage({ driverKind, model: "cli-model", input: 9999 }),
        ),
      ],
    });
    const result = await parser.parse();
    expect(result.incomplete).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "openmausbot",
      model: "api-model",
      project: "Project",
      inputTokens: 675,
      outputTokens: 90,
      reasoningTokens: 0,
      cachedTokens: 180,
      cacheCreationTokens: 45,
      totalTokens: 990,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 2,
      totalTokens: 990,
    });
  });

  it("uses bots.json project metadata and counts one bot reply per turn", async () => {
    const { parser } = fixture({
      messages: [
        textMessage("u1", "user", at),
        textMessage("b1", "bot", at + 1000),
        textMessage("b2", "bot", at + 2000),
      ],
      usage: [usage()],
    });
    const result = await parser.parse();
    expect(result.buckets[0].project).toBe("Project");
    expect(result.sessions[0]).toMatchObject({
      messageCount: 2,
      userMessageCount: 1,
      totalTokens: 110,
    });
  });

  it("keeps cache-only usage and creates a session for usage-only threads", async () => {
    const { parser } = fixture({
      messages: [],
      usage: [
        usage({
          input: 0,
          output: 0,
          cachedInput: 40,
          cacheWrite: 5,
        }),
      ],
    });
    const result = await parser.parse();
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 40,
      cacheCreationTokens: 5,
      totalTokens: 45,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 0,
      totalTokens: 45,
    });
  });

  it("returns empty for a missing database without querying", async () => {
    const dataDir = temp();
    mkdirSync(join(dataDir, "usage"), { recursive: true });
    writeFileSync(
      join(dataDir, "usage", "2026-11.jsonl"),
      JSON.stringify(usage()),
    );
    const queryRows = vi.fn();
    const parser = new OpenMausBotParser({ dataDir, queryRows });
    expect(parser.isInstalled()).toBe(false);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
    expect(queryRows).not.toHaveBeenCalled();
  });

  it("marks locked or incompatible message schemas incomplete", async () => {
    for (const error of [
      new Error("database is locked"),
      new Error("no such column: thread_id"),
    ]) {
      const dataDir = temp();
      writeFileSync(join(dataDir, "messages.db"), "test double");
      const result = await new OpenMausBotParser({
        dataDir,
        queryRows: async () => {
          throw error;
        },
      }).parse();
      expect(result).toEqual({ buckets: [], sessions: [], incomplete: true });
    }
  });

  it("treats missing bots and usage as optional but reports malformed inputs", async () => {
    const optional = fixture({ missingBots: true, missingUsage: true });
    expect((await optional.parser.parse()).incomplete).toBeUndefined();

    const malformedBots = fixture({ bots: "{broken", usage: [usage()] });
    const botsResult = await malformedBots.parser.parse();
    expect(botsResult.incomplete).toBe(true);
    expect(botsResult.buckets[0].totalTokens).toBe(110);

    const malformedUsage = fixture({
      rawUsage: `${JSON.stringify(usage())}\n{broken`,
    });
    const usageResult = await malformedUsage.parser.parse();
    expect(usageResult.partial).toBe(true);
    expect(usageResult.buckets[0].totalTokens).toBe(110);
  });

  it("queries explicit 6 columns without SELECT *, flags partial on unanchored API usage, rejects 0 timestamps, and tie-breaks UUIDs deterministically", async () => {
    const dataDir = temp();
    writeFileSync(join(dataDir, "messages.db"), "test double");
    mkdirSync(join(dataDir, "usage"), { recursive: true });
    writeFileSync(
      join(dataDir, "usage", "2026-11.jsonl"),
      [
        // Unanchored API-driver usage (no timestamp, no matching thread messages)
        JSON.stringify(usage({ threadId: "orphan-thread", at: null })),
        // Zero timestamp -> invalid, unanchored
        JSON.stringify(usage({ threadId: "s1", at: 0 })),
      ].join("\n"),
    );

    let capturedQuery = "";
    const parser = new OpenMausBotParser({
      dataDir,
      queryRows: async <T>(_dbPath: string, sql: string) => {
        capturedQuery = sql;
        return [
          {
            id: "uuid-b",
            thread_id: "s1",
            at,
            role: "bot",
            kind: "text",
            json: JSON.stringify({ turnId: "" }),
          },
          {
            id: "uuid-a",
            thread_id: "s1",
            at,
            role: "user",
            kind: "text",
            json: "{}",
          },
          {
            id: "uuid-zero",
            thread_id: "s1",
            at: 0,
            role: "user",
            kind: "text",
            json: "{}",
          },
        ] as T[];
      },
    });

    const result = await parser.parse();
    expect(capturedQuery).toBe(
      "SELECT id, thread_id, at, role, kind, json FROM messages",
    );
    expect(result.partial).toBe(true);
    // uuid-a sorts before uuid-b at the same timestamp, so bot without turnId sees hasPrompt=true
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      messageCount: 2,
      userMessageCount: 1,
    });
    // Zero timestamp usage fell back to lastMessageAt of s1; orphan triggered partial
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.totalTokens).toBe(110);
  });
});
