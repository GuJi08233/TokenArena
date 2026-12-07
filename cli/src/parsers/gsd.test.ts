import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  extractGsdProjectFromCwd,
  extractGsdProjectFromDir,
  GsdParser,
} from "./gsd";

const makeTempDir = useTempDirs();

describe("gsd project resolution", () => {
  it("extracts the cwd leaf when a session header is present", () => {
    expect(extractGsdProjectFromCwd("/Users/dev/tokenarena")).toBe(
      "tokenarena",
    );
  });

  it("decodes URI-encoded workspace directories", () => {
    expect(
      extractGsdProjectFromDir(
        "/tmp/sessions/%2FUsers%2Fdev%2Ftokenarena/session-1.jsonl",
        "/tmp/sessions",
      ),
    ).toBe("tokenarena");
  });
});

describe("GsdParser", () => {
  it("parses GSD-2 sessions and ignores toolResult messages", async () => {
    const sessionsDir = makeTempDir("tokenarena-gsd-");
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

    const parser = new GsdParser(sessionsDir);
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "gsd",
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
      source: "gsd",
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
    const sessionsDir = makeTempDir("tokenarena-gsd-accounting-");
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

    // Original session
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

    // Forked session copying sharedRow + adding a cache_write-only turn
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

    // Unrelated session reusing bare id "msg-1" at a different timestamp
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

    const parser = new GsdParser(sessionsDir);
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "gsd",
      model: "claude-sonnet-4",
      project: "tokenarena",
      // sharedRow (once): in=100, out=30, rs=20, cr=30, cw=40
      // msg-2: cw=25
      // sess-2 msg-1: in=10, out=10, rs=5, cr=8, cw=12
      inputTokens: 110,
      outputTokens: 40,
      reasoningTokens: 25,
      cachedTokens: 38,
      cacheCreationTokens: 77,
      totalTokens: 290,
    });
  });
});
