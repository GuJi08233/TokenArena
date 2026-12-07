import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { QwenPawParser } from "./qwenpaw";

const makeTempDir = useTempDirs();

function hashSession(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

describe("QwenPawParser", () => {
  it("parses daily token_usage.json records into buckets", async () => {
    const dataDir = makeTempDir("tokenarena-qwenpaw-");
    const usagePath = join(dataDir, "token_usage.json");
    writeFileSync(
      usagePath,
      JSON.stringify({
        "2026-04-29": {
          "poco:grok-4.20-0309-reasoning": {
            provider_id: "poco",
            model_name: "grok-4.20-0309-reasoning",
            prompt_tokens: 14313115,
            completion_tokens: 94528,
            call_count: 523,
          },
        },
      }),
      "utf-8",
    );

    const emptyWorkspace = makeTempDir("tokenarena-qwenpaw-ws-");
    const parser = new QwenPawParser({
      usagePath,
      workspacePath: emptyWorkspace,
    });
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "qwenpaw",
      model: "poco:grok-4.20-0309-reasoning",
      project: "unknown",
      bucketStart: "2026-04-29T00:00:00.000Z",
      inputTokens: 14313115,
      outputTokens: 94528,
      reasoningTokens: 0,
      cachedTokens: 0,
      totalTokens: 14407643,
    });
    expect(result.sessions).toEqual([]);
  });

  it("falls back to record key when provider and model are missing", async () => {
    const dataDir = makeTempDir("tokenarena-qwenpaw-");
    const usagePath = join(dataDir, "token_usage.json");
    writeFileSync(
      usagePath,
      JSON.stringify({
        "2026-04-29": {
          "custom:model": {
            prompt_tokens: 10,
            completion_tokens: 5,
          },
        },
      }),
      "utf-8",
    );

    const emptyWorkspace = makeTempDir("tokenarena-qwenpaw-ws-");
    const parser = new QwenPawParser({
      usagePath,
      workspacePath: emptyWorkspace,
    });
    const result = await parser.parse();

    expect(result.buckets[0]?.model).toBe("custom:model");
  });

  it("skips null/array date buckets and rolled-over dates like 2026-02-31 without dropping later valid dates", async () => {
    const dataDir = makeTempDir("tokenarena-qwenpaw-null-bucket-");
    const usagePath = join(dataDir, "token_usage.json");
    writeFileSync(
      usagePath,
      JSON.stringify({
        "2026-02-31": {
          "openai:gpt-5": { prompt_tokens: 999, completion_tokens: 1 },
        },
        "2026-04-28": null,
        "2026-04-29": ["unexpected-array"],
        "2026-04-30": {
          "openai:gpt-5": { prompt_tokens: 100, completion_tokens: 25 },
        },
      }),
      "utf-8",
    );

    const emptyWorkspace = makeTempDir("tokenarena-qwenpaw-ws-");
    const result = await new QwenPawParser({
      usagePath,
      workspacePath: emptyWorkspace,
    }).parse();

    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      bucketStart: "2026-04-30T00:00:00.000Z",
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
    });
  });

  it("marks partial when token_usage.json is corrupt", async () => {
    const dataDir = makeTempDir("tokenarena-qwenpaw-bad-json-");
    const usagePath = join(dataDir, "token_usage.json");
    writeFileSync(usagePath, "{broken", "utf-8");

    const result = await new QwenPawParser({
      usagePath,
      workspacePath: makeTempDir("tokenarena-qwenpaw-ws-"),
    }).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets).toEqual([]);
  });

  it("parses workspace sessions using hashed sessionHash, 24-hour userPromptHours, and turn-based activeSeconds", async () => {
    const workspaceBase = makeTempDir("tokenarena-qwenpaw-workspace-");
    const workspacePath = join(workspaceBase, "default");
    mkdirSync(workspacePath);
    mkdirSync(join(workspacePath, "sessions"));

    const chatsPath = join(workspacePath, "chats.json");
    writeFileSync(
      chatsPath,
      JSON.stringify({
        chats: [
          {
            channel: "console",
            created_at: "2026-04-29T06:05:35.054638Z",
            id: "0390e8e8-07a1-4f03-9aa9-aaa18889446b",
            name: "重新测试 cdp 的",
            session_id: "1777442725936",
            user_id: "default",
            status: "idle",
            updated_at: "2026-04-29T06:09:09.729529Z",
          },
        ],
        version: 1,
      }),
      "utf-8",
    );

    const sessionFilePath = join(
      workspacePath,
      "sessions",
      "default_1777442725936.json",
    );
    writeFileSync(
      sessionFilePath,
      JSON.stringify({
        agent: {
          memory: {
            content: [
              [
                {
                  id: "msg_1",
                  name: "user",
                  role: "user",
                  content: [{ type: "text", text: "测试消息" }],
                  timestamp: "2026-04-29T06:05:35.000Z",
                  metadata: {},
                },
                null,
              ],
              [
                {
                  id: "msg_2",
                  name: "assistant",
                  role: "assistant",
                  content: [{ type: "text", text: "回复消息1" }],
                  timestamp: "2026-04-29T06:05:40.000Z",
                  metadata: {},
                },
                null,
              ],
              [
                {
                  id: "msg_3",
                  name: "assistant",
                  role: "assistant",
                  content: [{ type: "text", text: "回复消息2" }],
                  timestamp: "2026-04-29T06:05:52.000Z",
                  metadata: {},
                },
                null,
              ],
            ],
          },
        },
      }),
      "utf-8",
    );

    const parser = new QwenPawParser({ workspacePath: workspaceBase });
    const result = await parser.parse();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "qwenpaw",
      project: "default",
      sessionHash: hashSession("default:1777442725936"),
      durationSeconds: 17,
      activeSeconds: 12,
      messageCount: 3,
      userMessageCount: 1,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      primaryModel: "",
    });
    expect(result.sessions[0].sessionHash).toMatch(/^[0-9a-f]{16}$/);
    expect(result.sessions[0].userPromptHours).toHaveLength(24);
    expect(result.sessions[0].userPromptHours[6]).toBe(1);
  });

  it("handles malformed workspace data gracefully and marks partial", async () => {
    const workspaceBase = makeTempDir("tokenarena-qwenpaw-workspace-");
    const workspacePath = join(workspaceBase, "default");
    mkdirSync(workspacePath);
    mkdirSync(join(workspacePath, "sessions"));

    const chatsPath = join(workspacePath, "chats.json");
    writeFileSync(chatsPath, "invalid json", "utf-8");

    const parser = new QwenPawParser({ workspacePath: workspaceBase });
    const result = await parser.parse();

    expect(result.sessions).toEqual([]);
    expect(result.partial).toBe(true);
  });

  it("isInstalled returns true when workspace exists", () => {
    const workspaceBase = makeTempDir("tokenarena-qwenpaw-installed-");
    const workspacePath = join(workspaceBase, "default");
    mkdirSync(workspacePath);

    const parser = new QwenPawParser({ workspacePath: workspaceBase });
    expect(parser.isInstalled()).toBe(true);
  });

  it("handles out-of-order, malformed tuples, and invalid session message timestamps without inverting firstMessageAt", async () => {
    const workspaceBase = makeTempDir("tokenarena-qwenpaw-unsorted-");
    const workspacePath = join(workspaceBase, "default");
    mkdirSync(workspacePath);
    mkdirSync(join(workspacePath, "sessions"));

    writeFileSync(
      join(workspacePath, "chats.json"),
      JSON.stringify({
        chats: [
          {
            channel: "console",
            created_at: "2026-04-29T06:00:00.000Z",
            id: "chat-1",
            name: "unsorted",
            session_id: "sess-unsorted",
            user_id: "default",
            status: "idle",
            updated_at: "2026-04-29T06:10:00.000Z",
          },
          // Duplicate chat entry referencing the same session must not double-count messages.
          {
            channel: "console",
            created_at: "2026-04-29T06:00:00.000Z",
            id: "chat-1-dup",
            name: "unsorted-dup",
            session_id: "sess-unsorted",
            user_id: "default",
            status: "idle",
            updated_at: "2026-04-29T06:10:00.000Z",
          },
        ],
        version: 1,
      }),
      "utf-8",
    );

    writeFileSync(
      join(workspacePath, "sessions", "default_sess-unsorted.json"),
      JSON.stringify({
        agent: {
          memory: {
            content: [
              "not-a-tuple",
              null,
              [
                {
                  id: "msg_later",
                  name: "assistant",
                  role: "assistant",
                  content: [{ type: "text", text: "later" }],
                  timestamp: "2026-04-29T06:10:00.000Z",
                },
                null,
              ],
              [
                {
                  id: "msg_bad_ts",
                  name: "user",
                  role: "user",
                  content: [{ type: "text", text: "invalid" }],
                  timestamp: "not-a-valid-date",
                },
                null,
              ],
              [
                {
                  id: "msg_earlier",
                  name: "user",
                  role: "user",
                  content: [{ type: "text", text: "earlier" }],
                  timestamp: "2026-04-29T06:05:00.000Z",
                },
                null,
              ],
            ],
          },
        },
      }),
      "utf-8",
    );

    const parser = new QwenPawParser({ workspacePath: workspaceBase });
    const result = await parser.parse();

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "qwenpaw",
      project: "default",
      sessionHash: hashSession("default:sess-unsorted"),
      firstMessageAt: "2026-04-29T06:05:00.000Z",
      lastMessageAt: "2026-04-29T06:10:00.000Z",
      durationSeconds: 300,
      activeSeconds: 300,
      messageCount: 2,
      userMessageCount: 1,
      primaryModel: "",
    });
  });

  it("isolates colliding sessionIds across workspaces and across channels", async () => {
    const workspaceBase = makeTempDir("tokenarena-qwenpaw-collisions-");
    for (const ws of ["ws-a", "ws-b"]) {
      const wsDir = join(workspaceBase, ws);
      mkdirSync(join(wsDir, "sessions"), { recursive: true });
      writeFileSync(
        join(wsDir, "chats.json"),
        JSON.stringify({
          chats: [
            {
              channel: "console",
              session_id: "shared",
              user_id: "u1",
            },
            ...(ws === "ws-a"
              ? [
                  {
                    channel: "slack",
                    session_id: "shared",
                    user_id: "u1",
                  },
                ]
              : []),
          ],
          version: 1,
        }),
        "utf-8",
      );
      writeFileSync(
        join(wsDir, "sessions", "console_shared.json"),
        JSON.stringify({
          agent: {
            memory: {
              content: [
                [
                  {
                    id: "m1",
                    role: "user",
                    timestamp: "2026-04-29T08:00:00.000Z",
                  },
                  null,
                ],
              ],
            },
          },
        }),
        "utf-8",
      );
      if (ws === "ws-a") {
        writeFileSync(
          join(wsDir, "sessions", "slack_shared.json"),
          JSON.stringify({
            agent: {
              memory: {
                content: [
                  [
                    {
                      id: "m2",
                      role: "user",
                      timestamp: "2026-04-29T09:00:00.000Z",
                    },
                    null,
                  ],
                  [
                    {
                      id: "m3",
                      role: "assistant",
                      timestamp: "2026-04-29T09:01:00.000Z",
                    },
                    null,
                  ],
                ],
              },
            },
          }),
          "utf-8",
        );
      }
    }

    const result = await new QwenPawParser({
      workspacePath: workspaceBase,
    }).parse();

    expect(result.sessions).toHaveLength(3);
    const hashes = new Set(result.sessions.map((s) => s.sessionHash));
    expect(hashes.size).toBe(3);
  });

  it("skips sessions with empty or whitespace session_id values", async () => {
    const workspaceBase = makeTempDir("tokenarena-qwenpaw-empty-sid-");
    const workspacePath = join(workspaceBase, "default");
    mkdirSync(workspacePath);
    mkdirSync(join(workspacePath, "sessions"));

    writeFileSync(
      join(workspacePath, "chats.json"),
      JSON.stringify({
        chats: [
          {
            channel: "console",
            created_at: "2026-04-29T06:00:00.000Z",
            id: "chat-empty",
            name: "empty",
            session_id: "",
            user_id: "default",
            status: "idle",
            updated_at: "2026-04-29T06:05:00.000Z",
          },
          {
            channel: "console",
            created_at: "2026-04-29T06:00:00.000Z",
            id: "chat-spaces",
            name: "spaces",
            session_id: "   ",
            user_id: "default",
            status: "idle",
            updated_at: "2026-04-29T06:05:00.000Z",
          },
        ],
        version: 1,
      }),
      "utf-8",
    );

    const sessionPayload = JSON.stringify({
      agent: {
        memory: {
          content: [
            [
              {
                id: "msg_1",
                name: "user",
                role: "user",
                content: [{ type: "text", text: "hi" }],
                timestamp: "2026-04-29T06:00:00.000Z",
              },
              null,
            ],
          ],
        },
      },
    });
    writeFileSync(
      join(workspacePath, "sessions", "console_.json"),
      sessionPayload,
      "utf-8",
    );
    writeFileSync(
      join(workspacePath, "sessions", "console_   .json"),
      sessionPayload,
      "utf-8",
    );

    const parser = new QwenPawParser({ workspacePath: workspaceBase });
    const result = await parser.parse();

    expect(result.sessions).toEqual([]);
  });
});
