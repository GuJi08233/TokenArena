import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  extractOhMyPiProjectFromCwd,
  extractOhMyPiProjectFromDir,
  OhMyPiParser,
} from "./oh-my-pi";

const makeTempDir = useTempDirs();

describe("oh-my-pi project resolution", () => {
  it("extracts the cwd leaf when a session header is present", () => {
    expect(extractOhMyPiProjectFromCwd("/Users/dev/tokenarena")).toBe(
      "tokenarena",
    );
  });

  it("decodes URI-encoded workspace directories", () => {
    expect(
      extractOhMyPiProjectFromDir(
        "/tmp/sessions/%2FUsers%2Fdev%2Ftokenarena/session-1.jsonl",
        "/tmp/sessions",
      ),
    ).toBe("tokenarena");
  });

  it("returns unknown for top-level session files and matches Windows drive prefixes case-insensitively", () => {
    expect(
      extractOhMyPiProjectFromDir(
        "/tmp/sessions/session-1.jsonl",
        "/tmp/sessions",
      ),
    ).toBe("unknown");
    expect(
      extractOhMyPiProjectFromDir(
        "C:\\Sessions\\%2Fwork%2FTokenArena\\session-1.jsonl",
        "c:\\sessions\\",
      ),
    ).toBe("TokenArena");
    expect(
      extractOhMyPiProjectFromDir(
        "D:\\Sessions\\workspace-MyProject\\session-1.jsonl",
        "d:\\sessions",
      ),
    ).toBe("MyProject");
  });
});

describe("OhMyPiParser", () => {
  it("parses oh-my-pi sessions and ignores toolResult messages", async () => {
    const sessionsDir = makeTempDir("tokenarena-oh-my-pi-");
    const sessionFileDir = join(sessionsDir, "workspace-tokenarena");
    mkdirSync(sessionFileDir, { recursive: true });

    const sessionPath = join(sessionFileDir, "20260326_sess-1.jsonl");
    writeFileSync(
      sessionPath,
      [
        JSON.stringify({
          type: "session",
          id: "sess-1",
          cwd: "/Users/dev/tokenarena",
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T10:00:00.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          id: "msg-1",
          timestamp: "2026-03-26T10:00:04.000Z",
          message: {
            role: "assistant",
            model: "gpt-5.4",
            usage: {
              input: 100,
              output: 30,
              cacheRead: 20,
            },
          },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T10:00:05.000Z",
          message: { role: "toolResult" },
        }),
      ].join("\n"),
      "utf-8",
    );

    const parser = new OhMyPiParser(sessionsDir);
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "oh-my-pi",
      model: "gpt-5.4",
      project: "tokenarena",
      inputTokens: 100,
      outputTokens: 30,
      reasoningTokens: 0,
      cachedTokens: 20,
      totalTokens: 150,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "oh-my-pi",
      project: "tokenarena",
      durationSeconds: 4,
      messageCount: 2,
      userMessageCount: 1,
      inputTokens: 100,
      outputTokens: 30,
      reasoningTokens: 0,
      cachedTokens: 20,
      totalTokens: 150,
      primaryModel: "gpt-5.4",
    });
  });

  it("subtracts reasoning from output, extracts cacheWrite, and scopes dedup keys safely", async () => {
    const sessionsDir = makeTempDir("tokenarena-oh-my-pi-accounting-");
    const sessionFileDir = join(sessionsDir, "workspace-tokenarena");
    mkdirSync(sessionFileDir, { recursive: true });

    const sharedRow = {
      type: "message",
      id: "msg-1",
      timestamp: "2026-03-26T10:00:04.000Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4",
        usage: {
          input: 100,
          output: 50,
          thinkingTokens: 20,
          cacheRead: 30,
          cacheWrite: 40,
        },
      },
    };

    writeFileSync(
      join(sessionFileDir, "sess-1.jsonl"),
      [
        JSON.stringify({
          type: "session",
          id: "sess-1",
          cwd: "/Users/dev/tokenarena",
        }),
        JSON.stringify(sharedRow),
      ].join("\n"),
      "utf-8",
    );

    // Forked copy + cache_write-only entry
    writeFileSync(
      join(sessionFileDir, "sess-1-fork.jsonl"),
      [
        JSON.stringify({
          type: "session",
          id: "sess-1-fork",
          cwd: "/Users/dev/tokenarena",
        }),
        JSON.stringify(sharedRow),
        JSON.stringify({
          type: "message",
          id: "msg-2",
          timestamp: "2026-03-26T10:01:00.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            usage: {
              cache_write: 25,
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    // Distinct session reusing bare id "msg-1" at a different timestamp
    writeFileSync(
      join(sessionFileDir, "sess-2.jsonl"),
      [
        JSON.stringify({
          type: "session",
          id: "sess-2",
          cwd: "/Users/dev/tokenarena",
        }),
        JSON.stringify({
          type: "message",
          id: "msg-1",
          timestamp: "2026-03-26T10:05:00.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            usage: {
              inputTokens: 10,
              outputTokens: 15,
              reasoningOutputTokens: 5,
              cacheReadTokens: 8,
              cacheWriteTokens: 12,
            },
          },
        }),
      ].join("\n"),
      "utf-8",
    );

    const parser = new OhMyPiParser(sessionsDir);
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "oh-my-pi",
      model: "claude-sonnet-4",
      project: "tokenarena",
      inputTokens: 110,
      outputTokens: 40,
      reasoningTokens: 25,
      cachedTokens: 38,
      cacheCreationTokens: 77,
      totalTokens: 290,
    });
  });
});
