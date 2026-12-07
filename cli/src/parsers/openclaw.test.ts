import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  extractOpenClawUsage,
  getOpenClawRoots,
  OpenClawParser,
} from "./openclaw";

const makeTempDir = useTempDirs();

describe("getOpenClawRoots", () => {
  it("includes profile deployments alongside the default and legacy roots", () => {
    const homeDir = makeTempDir("tokenarena-openclaw-home-");

    mkdirSync(join(homeDir, ".openclaw-prod"), { recursive: true });
    mkdirSync(join(homeDir, ".openclaw-dev"), { recursive: true });
    mkdirSync(join(homeDir, ".not-openclaw"), { recursive: true });
    writeFileSync(join(homeDir, ".openclaw-file"), "", "utf-8");

    expect(getOpenClawRoots(homeDir)).toEqual([
      join(homeDir, ".openclaw"),
      join(homeDir, ".openclaw-dev"),
      join(homeDir, ".openclaw-prod"),
      join(homeDir, ".clawdbot"),
      join(homeDir, ".moltbot"),
      join(homeDir, ".moldbot"),
    ]);
  });
});

describe("OpenClawParser", () => {
  it("detects installations from profile deployment roots", () => {
    const homeDir = makeTempDir("tokenarena-openclaw-install-");
    const profileRoot = join(homeDir, ".openclaw-work");
    mkdirSync(join(profileRoot, "agents"), { recursive: true });

    const parser = new OpenClawParser(() => getOpenClawRoots(homeDir));

    expect(parser.isInstalled()).toBe(true);
  });

  it("parses sessions from profile deployment roots", async () => {
    const homeDir = makeTempDir("tokenarena-openclaw-parse-");
    const sessionDir = join(
      homeDir,
      ".openclaw-prod",
      "agents",
      "demo-agent",
      "sessions",
    );
    mkdirSync(sessionDir, { recursive: true });

    const sessionPath = join(sessionDir, "session-1.jsonl");
    writeFileSync(
      sessionPath,
      [
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T10:00:00.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T10:00:05.000Z",
          message: {
            role: "assistant",
            model: "openclaw-v1",
            usage: {
              input_tokens: 120,
              completion_tokens: 45,
              cache_read_input_tokens: 30,
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    const parser = new OpenClawParser(() => getOpenClawRoots(homeDir));
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "openclaw",
      model: "openclaw-v1",
      project: "demo-agent",
      inputTokens: 120,
      outputTokens: 45,
      reasoningTokens: 0,
      cachedTokens: 30,
      totalTokens: 195,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "openclaw",
      project: "demo-agent",
      durationSeconds: 5,
      messageCount: 2,
      userMessageCount: 1,
      inputTokens: 120,
      outputTokens: 45,
      reasoningTokens: 0,
      cachedTokens: 30,
      totalTokens: 195,
      primaryModel: "openclaw-v1",
    });
  });

  it("subtracts cached and reasoning tokens for OpenAI-style usage while preserving Anthropic/Pi disjoint usage and cache writes", async () => {
    const homeDir = makeTempDir("tokenarena-openclaw-accounting-");
    const sessionDir = join(
      homeDir,
      ".openclaw",
      "agents",
      "accounting-agent",
      "sessions",
    );
    mkdirSync(sessionDir, { recursive: true });

    writeFileSync(
      join(sessionDir, "session-1.jsonl"),
      [
        JSON.stringify({
          type: "message",
          id: "m-openai",
          timestamp: "2026-03-26T10:00:01.000Z",
          message: {
            role: "assistant",
            model: "gpt-5.4",
            usage: {
              prompt_tokens: 1_000,
              completion_tokens: 200,
              prompt_tokens_details: { cached_tokens: 600 },
              completion_tokens_details: { reasoning_tokens: 50 },
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m-openai-flat",
          timestamp: "2026-03-26T10:00:02.000Z",
          message: {
            role: "assistant",
            model: "gpt-5.4",
            usage: {
              promptTokens: 500,
              completionTokens: 100,
              cacheRead: 200,
              reasoningTokens: 25,
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m-anthropic",
          timestamp: "2026-03-26T10:00:03.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            usage: {
              input_tokens: 100,
              output_tokens: 80,
              cache_read_input_tokens: 400,
              cache_creation_input_tokens: 150,
            },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m-pi",
          timestamp: "2026-03-26T10:00:04.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            usage: {
              input: 50,
              output: 60,
              cacheRead: 300,
              cacheWrite: 75,
              thinkingTokens: 20,
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    const parser = new OpenClawParser(() => getOpenClawRoots(homeDir));
    const result = await parser.parse();

    const gptBucket = result.buckets.find((b) => b.model === "gpt-5.4");
    expect(gptBucket).toMatchObject({
      inputTokens: 700, // (1000-600) + (500-200)
      outputTokens: 225, // (200-50) + (100-25)
      reasoningTokens: 75,
      cachedTokens: 800,
      cacheCreationTokens: 0,
      totalTokens: 1_800,
    });

    const claudeBucket = result.buckets.find(
      (b) => b.model === "claude-sonnet-4",
    );
    expect(claudeBucket).toMatchObject({
      inputTokens: 150, // 100 + 50
      outputTokens: 120, // 80 + (60-20)
      reasoningTokens: 20,
      cachedTokens: 700, // 400 + 300
      cacheCreationTokens: 225, // 150 + 75
      totalTokens: 1_215,
    });
  });

  it("deduplicates replayed and cross-root duplicate records without dropping distinct calls", async () => {
    const homeDir = makeTempDir("tokenarena-openclaw-dedup-");
    const primarySessions = join(
      homeDir,
      ".openclaw",
      "agents",
      "demo-agent",
      "sessions",
    );
    const legacySessions = join(
      homeDir,
      ".clawdbot",
      "agents",
      "demo-agent",
      "sessions",
    );
    mkdirSync(primarySessions, { recursive: true });
    mkdirSync(legacySessions, { recursive: true });

    const idRecord = JSON.stringify({
      type: "message",
      id: "msg-1",
      timestamp: "2026-03-26T10:00:01.000Z",
      message: {
        role: "assistant",
        model: "gpt-5.4",
        usage: { input: 100, output: 20 },
      },
    });
    const legacyRecord = JSON.stringify({
      type: "message",
      timestamp: "2026-03-26T10:00:02.000Z",
      message: {
        role: "assistant",
        model: "gpt-5.4",
        usage: { input: 50, output: 10 },
      },
    });
    // Same id at a different timestamp (distinct call in another session)
    const reusedIdLater = JSON.stringify({
      type: "message",
      id: "msg-1",
      timestamp: "2026-03-26T10:05:00.000Z",
      message: {
        role: "assistant",
        model: "gpt-5.4",
        usage: { input: 100, output: 20 },
      },
    });
    // Distinct id at the exact same timestamp & identical usage
    const separateIdSameTs = JSON.stringify({
      type: "message",
      id: "msg-2",
      timestamp: "2026-03-26T10:00:01.000Z",
      message: {
        role: "assistant",
        model: "gpt-5.4",
        usage: { input: 100, output: 20 },
      },
    });

    // Primary file replays idRecord and legacyRecord twice
    writeFileSync(
      join(primarySessions, "s1.jsonl"),
      [idRecord, idRecord, legacyRecord, legacyRecord, separateIdSameTs].join(
        "\n",
      ),
      "utf-8",
    );
    // Legacy root contains copied records plus a distinct later call reusing msg-1
    writeFileSync(
      join(legacySessions, "s1.jsonl"),
      [idRecord, legacyRecord, reusedIdLater].join("\n"),
      "utf-8",
    );

    const parser = new OpenClawParser(() => getOpenClawRoots(homeDir));
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      // idRecord (100/20) + legacyRecord (50/10) + separateIdSameTs (100/20) + reusedIdLater (100/20)
      inputTokens: 350,
      outputTokens: 70,
      totalTokens: 420,
    });
  });

  it("ignores non-positive or blank timestamps and falls back to message.timestamp", async () => {
    const homeDir = makeTempDir("tokenarena-openclaw-ts-");
    const sessionDir = join(
      homeDir,
      ".openclaw",
      "agents",
      "ts-agent",
      "sessions",
    );
    mkdirSync(sessionDir, { recursive: true });

    writeFileSync(
      join(sessionDir, "s1.jsonl"),
      [
        // obj.timestamp = 0 should fall back to message.timestamp
        JSON.stringify({
          type: "message",
          id: "zero-outer",
          timestamp: 0,
          message: {
            role: "assistant",
            model: "gpt-5.4",
            timestamp: "2026-03-26T10:00:05.000Z",
            usage: { input: 80, output: 20 },
          },
        }),
        // Both invalid / non-positive -> skipped cleanly
        JSON.stringify({
          type: "message",
          id: "zero-both",
          timestamp: 0,
          message: {
            role: "assistant",
            model: "gpt-5.4",
            timestamp: 0,
            usage: { input: 999, output: 1 },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "blank-both",
          timestamp: "   ",
          message: {
            role: "assistant",
            model: "gpt-5.4",
            timestamp: -5,
            usage: { input: 999, output: 1 },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    const parser = new OpenClawParser(() => getOpenClawRoots(homeDir));
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      bucketStart: "2026-03-26T10:00:00.000Z",
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    });
  });
});

describe("extractOpenClawUsage", () => {
  it("handles OpenAI Responses details and DeepSeek prompt_cache_* fields", () => {
    expect(
      extractOpenClawUsage({
        input_tokens: 1_000,
        output_tokens: 200,
        input_tokens_details: { cached_tokens: 600 },
        output_tokens_details: { reasoning_tokens: 40 },
      }),
    ).toEqual({
      inputTokens: 400,
      outputTokens: 160,
      reasoningTokens: 40,
      cachedTokens: 600,
      cacheCreationTokens: 0,
    });

    expect(
      extractOpenClawUsage({
        prompt_tokens: 1_000,
        completion_tokens: 100,
        prompt_cache_hit_tokens: 400,
        prompt_cache_write_tokens: 200,
      }),
    ).toEqual({
      inputTokens: 400,
      outputTokens: 100,
      reasoningTokens: 0,
      cachedTokens: 400,
      cacheCreationTokens: 200,
    });
  });

  it("keeps Gemini disjoint thoughts separate from output and subtracts cacheRead from prompt_tokens even with cacheWrite", () => {
    expect(
      extractOpenClawUsage({
        input: 500,
        output: 60,
        thoughts: 240,
      }),
    ).toEqual({
      inputTokens: 500,
      outputTokens: 60,
      reasoningTokens: 240,
      cachedTokens: 0,
      cacheCreationTokens: 0,
    });

    expect(
      extractOpenClawUsage({
        prompt_tokens: 1_000,
        completion_tokens: 100,
        cacheRead: 400,
        cacheWrite: 150,
      }),
    ).toEqual({
      inputTokens: 600,
      outputTokens: 100,
      reasoningTokens: 0,
      cachedTokens: 400,
      cacheCreationTokens: 150,
    });
  });
});

describe("OpenClawParser dedup, epoch strings, and partial errors", () => {
  it("avoids phantom 0-token sessions from legacy root copies, parses numeric epoch strings, and flags partial on corrupt JSON", async () => {
    const homeDir = makeTempDir("tokenarena-openclaw-legacy-copy-");
    const primarySessions = join(
      homeDir,
      ".openclaw",
      "agents",
      "demo-agent",
      "sessions",
    );
    const legacySessions = join(
      homeDir,
      ".clawdbot",
      "agents",
      "demo-agent",
      "sessions",
    );
    mkdirSync(primarySessions, { recursive: true });
    mkdirSync(legacySessions, { recursive: true });

    const lines = [
      JSON.stringify({
        type: "message",
        id: "u1",
        timestamp: "1774519200000", // numeric epoch string
        message: { role: "user", content: "hello" },
      }),
      JSON.stringify({
        type: "message",
        id: "a0",
        timestamp: "1774519202000",
        message: { role: "assistant", content: "thinking..." },
      }),
      JSON.stringify({
        type: "message",
        id: "a1",
        timestamp: "1774519205000",
        message: {
          role: "assistant",
          model: "gpt-5.4",
          usage: { input: 100, output: 20 },
        },
      }),
    ];

    writeFileSync(join(primarySessions, "s1.jsonl"), lines.join("\n"), "utf-8");
    // Exact copy in legacy root plus a corrupt line
    writeFileSync(
      join(legacySessions, "s1-copy.jsonl"),
      [...lines, "{broken json"].join("\n"),
      "utf-8",
    );

    const result = await new OpenClawParser(() =>
      getOpenClawRoots(homeDir),
    ).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({ totalTokens: 120 });
    // No phantom 0-token session created from the legacy copy!
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      messageCount: 3,
      userMessageCount: 1,
      totalTokens: 120,
    });
  });
});
