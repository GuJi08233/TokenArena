import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { DroidParser, extractDroidProject } from "./droid";

const makeTempDir = useTempDirs();

describe("extractDroidProject", () => {
  it("uses the final slug segment as the project name", () => {
    expect(extractDroidProject("workspace-tokenarena")).toBe("tokenarena");
  });
});

describe("DroidParser", () => {
  it("parses droid sessions and the paired settings file", async () => {
    const dataDir = makeTempDir("tokenarena-droid-");
    const sessionDir = join(dataDir, "workspace-tokenarena");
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
          timestamp: "2026-03-26T10:00:04.000Z",
          message: { role: "assistant" },
        }),
      ].join("\n"),
      "utf-8",
    );

    writeFileSync(
      join(sessionDir, "session-1.settings.json"),
      JSON.stringify({
        model: "droid-v1",
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 80,
          cacheReadTokens: 25,
          thinkingTokens: 15,
        },
      }),
      "utf-8",
    );

    const parser = new DroidParser(dataDir);
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "droid",
      model: "droid-v1",
      project: "tokenarena",
      inputTokens: 75,
      outputTokens: 65,
      reasoningTokens: 15,
      cachedTokens: 25,
      totalTokens: 180,
    });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "droid",
      project: "tokenarena",
      durationSeconds: 4,
      messageCount: 2,
      userMessageCount: 1,
      inputTokens: 75,
      outputTokens: 65,
      reasoningTokens: 15,
      cachedTokens: 25,
      totalTokens: 180,
      primaryModel: "droid-v1",
    });
  });

  it("anchors session snapshot usage to lastMessageTimestamp and clamps reasoningTokens to rawOutput", async () => {
    const dataDir = makeTempDir("tokenarena-droid-anchor-");
    const sessionDir = join(dataDir, "workspace-my-app");
    mkdirSync(sessionDir, { recursive: true });

    writeFileSync(
      join(sessionDir, "session-long.jsonl"),
      [
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T10:00:00.000Z",
          message: { role: "user" },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T10:45:00.000Z",
          message: { role: "assistant" },
        }),
      ].join("\n"),
      "utf-8",
    );

    writeFileSync(
      join(sessionDir, "session-long.settings.json"),
      JSON.stringify({
        model: "droid-v2",
        tokenUsage: {
          inputTokens: -50,
          outputTokens: 60,
          cacheReadTokens: true,
          thinkingTokens: 90,
        },
      }),
      "utf-8",
    );

    const result = await new DroidParser(dataDir).parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      bucketStart: "2026-03-26T10:30:00.000Z",
      model: "droid-v2",
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 60,
      cachedTokens: 0,
      totalTokens: 60,
    });
  });

  it("marks corrupt session/settings files partial while retaining healthy sessions", async () => {
    const dataDir = makeTempDir("tokenarena-droid-corrupt-");
    const sessionDir = join(dataDir, "workspace-demo");
    mkdirSync(sessionDir, { recursive: true });

    writeFileSync(
      join(sessionDir, "broken.jsonl"),
      [
        "{not valid json",
        JSON.stringify({
          type: "message",
          timestamp: "2026-03-26T12:00:00.000Z",
          message: { role: "assistant" },
        }),
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(sessionDir, "broken.settings.json"),
      "{invalid json",
      "utf-8",
    );

    const result = await new DroidParser(dataDir).parse();
    expect(result.partial).toBe(true);
    expect(result.buckets).toEqual([]);
    expect(result.sessions).toHaveLength(1);
  });
});
