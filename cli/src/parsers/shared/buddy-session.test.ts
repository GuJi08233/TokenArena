import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../../testing/temp-dir";
import {
  BuddySessionParser,
  parseBuddyUsage,
  stripCustomLocalPrefix,
} from "./buddy-session";

const makeTempDir = useTempDirs("tokenarena-buddy-");

function writeSession(
  projectsDir: string,
  project: string,
  sessionId: string,
  rows: unknown[],
): string {
  const projectDir = join(projectsDir, project);
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${sessionId}.jsonl`);
  writeFileSync(
    filePath,
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  return filePath;
}

function writeSubagent(
  projectsDir: string,
  project: string,
  parentSessionId: string,
  rows: unknown[],
): string {
  const dir = join(projectsDir, project, parentSessionId, "subagents");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "agent-1.jsonl");
  writeFileSync(
    filePath,
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  return filePath;
}

function parser(projectsDir: string, mode: "workbuddy" | "codebuddy") {
  return new BuddySessionParser({
    id: mode,
    name: mode,
    projectsDir,
    mode,
  });
}

const user = {
  id: "u1",
  sessionId: "s1",
  timestamp: Date.parse("2026-12-01T12:00:00.000Z"),
  type: "message",
  role: "user",
  cwd: "/work/project",
  content: [{ type: "input_text", text: "hello" }],
};

describe("BuddySessionParser usage", () => {
  it("splits rawUsage cache and thinking out of inclusive totals", async () => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, "work-project", "s1", [
      user,
      {
        id: "a1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
        type: "message",
        role: "assistant",
        providerData: {
          model: "glm-5",
          rawUsage: {
            prompt_tokens: 1200,
            completion_tokens: 34,
            prompt_cache_hit_tokens: 700,
            cache_read_input_tokens: 1000,
            prompt_cache_write_tokens: 100,
            cache_creation_input_tokens: 80,
            completion_thinking_tokens: 5,
            completion_tokens_details: { reasoning_tokens: 8 },
          },
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      },
    ]);

    const result = await parser(projectsDir, "workbuddy").parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "glm-5",
      project: "project",
      inputTokens: 100,
      outputTokens: 26,
      reasoningTokens: 8,
      cachedTokens: 1000,
      cacheCreationTokens: 100,
      totalTokens: 1234,
    });
  });

  it("reads legacy providerData.usage in camelCase and snake_case", async () => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, "work-project", "s1", [
      user,
      {
        id: "a1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
        type: "message",
        role: "assistant",
        providerData: {
          model: "camel",
          usage: {
            inputTokens: 500,
            outputTokens: 50,
            inputTokensDetails: [{ cached_tokens: 400 }],
            cacheCreationTokens: 20,
            outputTokensDetails: [{ reasoning_tokens: 10 }],
          },
        },
      },
      {
        id: "a2",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:02.000Z"),
        type: "message",
        role: "assistant",
        providerData: {
          model: "snake",
          usage: {
            input_tokens: 300,
            output_tokens: 30,
            input_tokens_details: [{ cached_tokens: 100 }],
            cache_creation_input_tokens: 50,
            output_tokens_details: [{ reasoning_tokens: 6 }],
          },
        },
      },
    ]);

    const result = await parser(projectsDir, "workbuddy").parse();

    expect(
      result.buckets.find((bucket) => bucket.model === "camel"),
    ).toMatchObject({
      inputTokens: 80,
      outputTokens: 40,
      reasoningTokens: 10,
      cachedTokens: 400,
      cacheCreationTokens: 20,
      totalTokens: 550,
    });
    expect(
      result.buckets.find((bucket) => bucket.model === "snake"),
    ).toMatchObject({
      inputTokens: 150,
      outputTokens: 24,
      reasoningTokens: 6,
      cachedTokens: 100,
      cacheCreationTokens: 50,
      totalTokens: 330,
    });
  });

  it("deduplicates WorkBuddy usage by event id or messageId", async () => {
    const projectsDir = makeTempDir();
    const assistant = (id: string, messageId: string, input: number) => ({
      id,
      sessionId: "s1",
      timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
      type: "message",
      role: "assistant",
      providerData: {
        model: "glm-5",
        messageId,
        rawUsage: { prompt_tokens: input, completion_tokens: 10 },
      },
    });
    writeSession(projectsDir, "work-project", "s1", [
      user,
      assistant("a1", "m1", 100),
      assistant("a1", "m1", 100),
      assistant("a2", "m1", 100),
      assistant("a3", "m2", 50),
    ]);

    const result = await parser(projectsDir, "workbuddy").parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 150,
      outputTokens: 20,
      totalTokens: 170,
    });
    expect(result.sessions[0].messageCount).toBe(3);
  });

  it("keeps the most complete WorkBuddy snapshot for a repeated messageId", async () => {
    const projectsDir = makeTempDir();
    const snapshot = (id: string, input: number, output: number) => ({
      id,
      sessionId: "s1",
      timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
      type: "message",
      role: "assistant",
      providerData: {
        model: "glm-5",
        messageId: "m1",
        rawUsage: { prompt_tokens: input, completion_tokens: output },
      },
    });
    writeSession(projectsDir, "work-project", "s1", [
      user,
      snapshot("a1", 100, 10),
      snapshot("a2", 160, 14),
    ]);

    const result = await parser(projectsDir, "workbuddy").parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 160,
      outputTokens: 14,
      totalTokens: 174,
    });
    expect(result.sessions[0].messageCount).toBe(2);
  });

  it("uses session + messageId + stepSeq for CodeBuddy requests", async () => {
    const projectsDir = makeTempDir();
    const call = (
      id: string,
      sessionId: string,
      stepSeq: number,
      input: number,
    ) => ({
      id,
      sessionId,
      timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
      type: "function_call",
      providerData: {
        messageId: "m1",
        stepSeq,
        requestModelId: "custom-local:deepseek-flash",
        model: "display-alias",
        rawUsage: { prompt_tokens: input, completion_tokens: 5 },
      },
    });
    writeSession(projectsDir, "work-project", "s1", [
      user,
      call("c1", "s1", 1, 100),
      call("c1-copy", "s1", 1, 100),
      call("c2", "s1", 2, 200),
    ]);
    writeSession(projectsDir, "work-project", "s2", [
      { ...user, id: "u2", sessionId: "s2" },
      call("c3", "s2", 1, 50),
    ]);

    const result = await parser(projectsDir, "codebuddy").parse();

    expect(result.buckets[0]).toMatchObject({
      model: "deepseek-flash",
      inputTokens: 350,
      outputTokens: 15,
      totalTokens: 365,
    });
    expect(result.sessions).toHaveLength(2);
  });

  it("keeps the max-total or latest-timestamp snapshot on duplicate CodeBuddy steps and ignores invalid timestamps", async () => {
    const projectsDir = makeTempDir();
    const t1 = Date.parse("2026-12-01T12:00:01.000Z");
    const t2 = Date.parse("2026-12-01T12:00:05.000Z");
    const t3 = Date.parse("2026-12-01T12:35:00.000Z");
    writeSession(projectsDir, "work-project", "s1", [
      user,
      {
        id: "c1-small",
        sessionId: "s1",
        timestamp: t1,
        type: "function_call",
        providerData: {
          messageId: "m1",
          stepSeq: 1,
          requestModelId: "custom-local:deepseek-flash",
          rawUsage: { prompt_tokens: 100, completion_tokens: 10 },
        },
      },
      {
        id: "c1-larger",
        sessionId: "s1",
        timestamp: t2,
        type: "function_call",
        providerData: {
          messageId: "m1",
          stepSeq: 1,
          requestModelId: "custom-local:deepseek-flash",
          rawUsage: { prompt_tokens: 180, completion_tokens: 20 },
        },
      },
      {
        id: "c1-same-total-later",
        sessionId: "s1",
        timestamp: t3,
        type: "function_call",
        providerData: {
          messageId: "m1",
          stepSeq: 1,
          requestModelId: "custom-local:deepseek-flash",
          rawUsage: { prompt_tokens: 180, completion_tokens: 20 },
        },
      },
      {
        id: "c-invalid-ts",
        sessionId: "s1",
        timestamp: 0,
        type: "function_call",
        providerData: {
          messageId: "m2",
          stepSeq: 1,
          requestModelId: "custom-local:deepseek-flash",
          rawUsage: { prompt_tokens: 999, completion_tokens: 1 },
        },
      },
    ]);

    const result = await parser(projectsDir, "codebuddy").parse();

    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "deepseek-flash",
      bucketStart: "2026-12-01T12:30:00.000Z",
      inputTokens: 180,
      outputTokens: 20,
      totalTokens: 200,
    });
  });

  it.each([
    "workbuddy",
    "codebuddy",
  ] as const)("attributes %s subagent usage to the parent without counting delegated prompts", async (mode) => {
    const projectsDir = makeTempDir();
    writeSession(projectsDir, "work-project", "s1", [
      user,
      {
        id: "a1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
        type: "message",
        role: "assistant",
        providerData: {
          model: "glm-5",
          rawUsage: { prompt_tokens: 100, completion_tokens: 10 },
        },
      },
    ]);
    writeSubagent(projectsDir, "work-project", "s1", [
      {
        ...user,
        id: "child-user",
        sessionId: "child-session",
        content: [{ type: "input_text", text: "delegated task" }],
      },
      {
        id: "child-a1",
        sessionId: "child-session",
        timestamp: Date.parse("2026-12-01T12:00:02.000Z"),
        type: "message",
        role: "assistant",
        providerData: {
          model: "glm-5",
          rawUsage: { prompt_tokens: 50, completion_tokens: 5 },
        },
      },
    ]);

    const result = await parser(projectsDir, mode).parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 150,
      outputTokens: 15,
      totalTokens: 165,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0].userMessageCount).toBe(1);
    expect(result.sessions[0].sessionHash).toBe(
      createHash("sha256").update("s1").digest("hex").slice(0, 16),
    );
  });

  it("marks malformed JSONL partial while retaining valid usage", async () => {
    const projectsDir = makeTempDir();
    const filePath = writeSession(projectsDir, "work-project", "s1", [
      user,
      {
        id: "a1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
        type: "message",
        role: "assistant",
        providerData: {
          model: "glm-5",
          rawUsage: { prompt_tokens: 10, completion_tokens: 2 },
        },
      },
    ]);
    writeFileSync(filePath, '{"broken"\n', { flag: "a" });

    const result = await parser(projectsDir, "workbuddy").parse();

    expect(result.partial).toBe(true);
    expect(result.buckets[0].totalTokens).toBe(12);
  });
});

describe("Buddy usage helpers", () => {
  it("prefers rawUsage over legacy usage and ignores user records", () => {
    expect(
      parseBuddyUsage(
        {
          rawUsage: { prompt_tokens: 20, completion_tokens: 4 },
          usage: { inputTokens: 999, outputTokens: 999 },
        },
        "workbuddy",
      ),
    ).toMatchObject({ inputTokens: 20, outputTokens: 4 });
    expect(
      parseBuddyUsage(
        { rawUsage: { prompt_tokens: 20 } },
        "workbuddy",
        "message",
        "user",
      ),
    ).toBeNull();
    expect(
      parseBuddyUsage(
        { rawUsage: { prompt_tokens: 20 } },
        "codebuddy",
        "reasoning",
      ),
    ).toBeNull();
  });

  it("strips only a non-empty custom-local prefix", () => {
    expect(stripCustomLocalPrefix(" custom-local:deepseek-flash ")).toBe(
      "deepseek-flash",
    );
    expect(stripCustomLocalPrefix("custom-local:")).toBe("custom-local:");
    expect(stripCustomLocalPrefix("custom-other:model")).toBe(
      "custom-other:model",
    );
  });

  it("parses ISO timestamps, falls back past empty rawUsage, takes max across aliased detail keys, and ignores shallow subagents dirs", async () => {
    expect(
      parseBuddyUsage(
        {
          rawUsage: {},
          usage: {
            inputTokens: 500,
            outputTokens: 50,
            inputTokensDetails: [{ cached_tokens: 300 }],
            input_tokens_details: [{ cached_tokens: 300 }],
            outputTokensDetails: [{ reasoning_tokens: 10 }],
            output_tokens_details: [{ reasoning_tokens: 10 }],
          },
        },
        "workbuddy",
      ),
    ).toEqual({
      inputTokens: 200,
      outputTokens: 40,
      reasoningTokens: 10,
      cachedTokens: 300,
      cacheCreationTokens: 0,
    });

    const projectsDir = makeTempDir();
    const shallowDir = join(projectsDir, "work-project", "subagents");
    mkdirSync(shallowDir, { recursive: true });
    writeFileSync(
      join(shallowDir, "s-iso.jsonl"),
      `${JSON.stringify({
        id: "a1",
        timestamp: "2026-12-01T12:00:01.000Z",
        type: "message",
        role: "assistant",
        cwd: "/work/project",
        providerData: {
          model: "glm-5",
          rawUsage: { prompt_tokens: 50, completion_tokens: 10 },
        },
      })}\n`,
    );

    const result = await parser(projectsDir, "workbuddy").parse();
    expect(result.partial).toBeUndefined();
    expect(result.buckets[0].totalTokens).toBe(60);
    expect(result.sessions[0].sessionHash).toBe(
      createHash("sha256").update("s-iso").digest("hex").slice(0, 16),
    );
  });
});
