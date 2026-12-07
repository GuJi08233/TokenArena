import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { getQoderCnConfigDir, QoderCnParser } from "./qoder-cn";

const makeTempDir = useTempDirs("qoder-cn-test-");

afterEach(() => {
  vi.unstubAllEnvs();
});

function writeJsonl(
  configDir: string,
  relativePath: string,
  lines: Array<string | Record<string, unknown>>,
): string {
  const filePath = join(configDir, "projects", relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    lines
      .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
      .join("\n"),
  );
  return filePath;
}

function user(
  uuid: string,
  timestamp = "2026-01-01T00:00:00Z",
): Record<string, unknown> {
  return {
    type: "user",
    uuid,
    timestamp,
    message: { role: "user", content: "hello" },
  };
}

function assistant({
  uuid = "assistant-1",
  messageId = "message-1",
  requestId = "request-1",
  timestamp = "2026-01-01T00:00:01Z",
  model = "qwen3-coder-plus",
  usage = {},
  stopReason,
}: {
  uuid?: string;
  messageId?: string;
  requestId?: string;
  timestamp?: string;
  model?: string;
  usage?: Record<string, unknown>;
  stopReason?: string;
} = {}): Record<string, unknown> {
  return {
    type: "assistant",
    uuid,
    requestId,
    timestamp,
    message: {
      id: messageId,
      model,
      usage,
      ...(stopReason ? { stop_reason: stopReason } : {}),
    },
  };
}

describe("QoderCnParser", () => {
  it("returns an empty result and file list when the directory is missing", async () => {
    const parser = new QoderCnParser(join(makeTempDir(), "missing"));

    expect(parser.listSourceFiles()).toEqual([]);
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
  });

  it("maps explicit input, output, cache read and cache write tokens", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-1.jsonl", [
      user("user-1"),
      assistant({
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 30,
        },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "qoder-cn",
      project: "project",
      model: "qwen3-coder-plus",
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 0,
      cachedTokens: 20,
      cacheCreationTokens: 30,
      totalTokens: 200,
    });
    expect(result.sessions[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 0,
      cachedTokens: 20,
      cacheCreationTokens: 30,
      totalTokens: 200,
    });
  });

  it("uses cache creation TTL components only when the total is absent", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-1.jsonl", [
      assistant({
        usage: {
          cache_read_input_tokens: 12,
          cache_creation: {
            ephemeral_5m_input_tokens: 5,
            ephemeral_1h_input_tokens: 3,
          },
        },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 12,
      cacheCreationTokens: 8,
      totalTokens: 20,
    });
  });

  it("keeps credits-only responses as session activity without inventing tokens", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-1.jsonl", [
      assistant({
        model: "auto",
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          credits: 1.5,
        },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets).toEqual([]);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      messageCount: 1,
      totalTokens: 0,
      primaryModel: "",
    });
  });

  it("merges streamed snapshots by message and request id and prefers DONE", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-1.jsonl", [
      assistant({
        uuid: "partial",
        usage: { input_tokens: 100, output_tokens: 5 },
      }),
      assistant({
        uuid: "final",
        timestamp: "2026-01-01T00:00:02Z",
        stopReason: "end_turn",
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 20,
          cache_creation_input_tokens: 30,
        },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(200);
    expect(result.sessions[0].messageCount).toBe(2);
  });

  it("deduplicates copied fork records across files", async () => {
    const configDir = makeTempDir();
    const copied = assistant({
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    writeJsonl(configDir, "host-project/source.jsonl", [copied]);
    writeJsonl(configDir, "host-project/fork.jsonl", [
      copied,
      assistant({
        uuid: "fork-only",
        messageId: "fork-message",
        requestId: "fork-request",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(165);
    expect(
      result.sessions.reduce((sum, session) => sum + session.totalTokens, 0),
    ).toBe(165);
  });

  it("rolls subagent usage and timing into the parent session", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/main-session.jsonl", [
      user("user-1"),
      assistant({
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    ]);
    writeJsonl(configDir, "host-project/main-session/subagents/agent-a.jsonl", [
      assistant({
        uuid: "subagent-1",
        messageId: "subagent-message",
        requestId: "subagent-request",
        usage: { input_tokens: 40, output_tokens: 20 },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(210);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].messageCount).toBe(3);
  });

  it("inherits the last explicit model when a later response omits it", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-1.jsonl", [
      assistant({
        messageId: "first",
        requestId: "first-request",
        model: "qwen3-coder-plus",
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
      assistant({
        uuid: "second",
        messageId: "second",
        requestId: "second-request",
        model: "",
        usage: { input_tokens: 20, output_tokens: 5 },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].model).toBe("qwen3-coder-plus");
    expect(result.buckets[0].totalTokens).toBe(40);
  });

  it("re-reads rewritten files instead of retaining earlier snapshots", async () => {
    const configDir = makeTempDir();
    const filePath = writeJsonl(configDir, "host-project/session-1.jsonl", [
      assistant({
        usage: { input_tokens: 100, output_tokens: 5 },
      }),
    ]);
    const parser = new QoderCnParser(configDir);
    expect((await parser.parse()).buckets[0].totalTokens).toBe(105);

    writeJsonl(configDir, "host-project/session-1.jsonl", [
      assistant({
        stopReason: "end_turn",
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
    ]);

    expect(filePath).toContain("session-1.jsonl");
    expect((await parser.parse()).buckets[0].totalTokens).toBe(150);
  });

  it("honors QODERCN_CONFIG_DIR and expands a home-relative override", async () => {
    const custom = makeTempDir();
    vi.stubEnv("QODERCN_CONFIG_DIR", custom);
    writeJsonl(custom, "host-project/session-1.jsonl", [
      assistant({ usage: { input_tokens: 1, output_tokens: 2 } }),
    ]);

    expect(new QoderCnParser().listSourceFiles()).toHaveLength(1);
    expect(
      getQoderCnConfigDir({ QODERCN_CONFIG_DIR: "~/custom" }, "C:\\home"),
    ).toBe(join("C:\\home", "custom"));
  });

  it("marks malformed JSONL as partial while retaining valid records", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-1.jsonl", [
      "{broken",
      assistant({ usage: { input_tokens: 10, output_tokens: 5 } }),
    ]);

    const result = await new QoderCnParser(configDir).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets[0].totalTokens).toBe(15);
  });

  it("lists exactly the JSONL files parse reads, including subagents", async () => {
    const configDir = makeTempDir();
    const main = writeJsonl(configDir, "host-project/session-1.jsonl", [
      user("user-1"),
    ]);
    const subagent = writeJsonl(
      configDir,
      "host-project/session-1/subagents/agent-a.jsonl",
      [assistant({ usage: { input_tokens: 1 } })],
    );
    writeFileSync(
      join(configDir, "projects", "host-project", "ignored.txt"),
      "x",
    );

    expect(new QoderCnParser(configDir).listSourceFiles().sort()).toEqual(
      [main, subagent].sort(),
    );
  });

  it("ignores ancestor directories named subagents and strips a leading UTF-8 BOM", async () => {
    const configDir = join(makeTempDir(), "subagents", "qoder-config");
    const filePath = join(
      configDir,
      "projects",
      "host-project",
      "session-real.jsonl",
    );
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `\uFEFF${JSON.stringify(assistant({ usage: { input_tokens: 15, output_tokens: 5 } }))}\n`,
    );

    const result = await new QoderCnParser(configDir).parse();

    expect(result.partial).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(20);
    expect(result.sessions[0].sessionHash).toBe(
      createHash("sha256").update("session-real").digest("hex").slice(0, 16),
    );
  });

  it("sets partial on invalid token counts, rejects <=0 timestamps, and drops unidentified chunk when 2+ identified requests exist", async () => {
    const configDir = makeTempDir();
    writeJsonl(configDir, "host-project/session-edge.jsonl", [
      // Invalid negative token count -> must set partial: true
      assistant({
        uuid: "bad-count",
        messageId: "msg-bad",
        requestId: "req-bad",
        usage: { input_tokens: -5, output_tokens: 10 },
      }),
      // Zero timestamp -> ignored
      {
        type: "assistant",
        uuid: "zero-ts",
        requestId: "req-zero",
        timestamp: 0,
        message: {
          id: "msg-zero",
          model: "qwen3-coder-plus",
          usage: { input_tokens: 999, output_tokens: 1 },
        },
      },
      // Same messageId with 1 unidentified chunk + 2 identified requests
      assistant({
        uuid: "u-anon",
        messageId: "msg-multi",
        requestId: "",
        usage: { input_tokens: 50, output_tokens: 5 },
      }),
      assistant({
        uuid: "u-req1",
        messageId: "msg-multi",
        requestId: "req-1",
        stopReason: "tool_use",
        usage: { input_tokens: 100, output_tokens: 20 },
      }),
      assistant({
        uuid: "u-req2",
        messageId: "msg-multi",
        requestId: "req-2",
        stopReason: "end_turn",
        usage: { input_tokens: 200, output_tokens: 30 },
      }),
    ]);

    const result = await new QoderCnParser(configDir).parse();
    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    // Only req-1 (120) + req-2 (230) = 350; unidentified chunk (55) is dropped!
    expect(result.buckets[0]?.totalTokens).toBe(350);
  });
});
