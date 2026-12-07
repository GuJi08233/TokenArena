import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  extractStepCodeProjectFromCwd,
  extractStepCodeProjectFromDir,
  getStepCodeSessionsDir,
  StepCodeParser,
} from "./stepcode";

const makeTempDir = useTempDirs();

function writeSession(
  sessionsDir: string,
  name: string,
  rows: unknown[],
  header: Record<string, unknown> = {},
): string {
  const projectDir = join(sessionsDir, "workspace-step-demo");
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${name}.jsonl`);
  writeFileSync(
    filePath,
    [
      {
        type: "session",
        version: 3,
        id: name,
        timestamp: "2026-12-01T12:00:00.000Z",
        cwd: "E:\\work\\step-demo",
        ...header,
      },
      ...rows,
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
  return filePath;
}

describe("StepCode paths", () => {
  it("uses the native agent layout by default", () => {
    expect(getStepCodeSessionsDir({})).toBe(
      join(homedir(), ".stepcode", "agent", "sessions"),
    );
  });

  it("prefers the official session directory override", () => {
    expect(
      getStepCodeSessionsDir({
        STEP_CODING_AGENT_DIR: "C:\\step-agent",
        STEP_CODING_AGENT_SESSION_DIR: " C:\\step-sessions ",
      }),
    ).toBe("C:\\step-sessions");
  });

  it("appends sessions to the official agent directory override", () => {
    expect(
      getStepCodeSessionsDir({ STEP_CODING_AGENT_DIR: "C:\\step-agent" }),
    ).toBe(join("C:\\step-agent", "sessions"));
  });

  it("extracts project names from Windows and encoded paths", () => {
    expect(extractStepCodeProjectFromCwd("E:\\work\\step-demo")).toBe(
      "step-demo",
    );
    expect(
      extractStepCodeProjectFromDir(
        "C:\\sessions\\%2Fwork%2Fstep-demo\\session.jsonl",
        "C:\\sessions",
      ),
    ).toBe("step-demo");
  });
});

describe("StepCodeParser", () => {
  it("parses the native session header and disjoint token counts", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-");
    writeSession(sessionsDir, "session-1", [
      {
        type: "message",
        id: "user-1",
        timestamp: "2026-12-01T12:00:01.000Z",
        message: {
          role: "user",
          timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
        },
      },
      {
        type: "message",
        id: "assistant-1",
        timestamp: "2026-12-01T12:35:00.000Z",
        message: {
          role: "assistant",
          provider: "step",
          model: "step-5",
          timestamp: Date.parse("2026-12-01T12:25:00.000Z"),
          usage: {
            input: 10,
            output: 2,
            cacheRead: 20,
            cacheWrite: 30,
            totalTokens: 62,
          },
        },
      },
    ]);

    const result = await new StepCodeParser(sessionsDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "stepcode",
      model: "step-5",
      project: "step-demo",
      bucketStart: "2026-12-01T12:00:00.000Z",
      inputTokens: 10,
      outputTokens: 2,
      reasoningTokens: 0,
      cachedTokens: 20,
      cacheCreationTokens: 30,
      totalTokens: 62,
    });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "stepcode",
      project: "step-demo",
      messageCount: 2,
      userMessageCount: 1,
      primaryModel: "step-5",
      inputTokens: 10,
      outputTokens: 2,
      cachedTokens: 20,
      cacheCreationTokens: 30,
      totalTokens: 62,
    });
  });

  it("counts tool, compaction and branch-summary usage without inventing a model", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-extended-");
    writeSession(sessionsDir, "extended", [
      {
        type: "message",
        id: "failed",
        timestamp: "2026-12-01T12:00:01.000Z",
        message: {
          role: "assistant",
          model: "requested",
          responseModel: "step-5",
          stopReason: "error",
          timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
          usage: { input: 10, output: 2, cacheRead: 20, cacheWrite: 30 },
        },
      },
      {
        type: "message",
        id: "tool",
        timestamp: "2026-12-01T12:00:02.000Z",
        message: {
          role: "toolResult",
          timestamp: Date.parse("2026-12-01T12:00:02.000Z"),
          usage: { input: 3, output: 4, cacheRead: 5, cacheWrite: 6 },
        },
      },
      {
        type: "compaction",
        id: "compact",
        timestamp: "2026-12-01T12:00:03.000Z",
        usage: { input: 7, output: 8, cacheWrite: 9 },
      },
      {
        type: "branch_summary",
        id: "summary",
        timestamp: "2026-12-01T12:00:04.000Z",
        usage: { input: 1, cacheWrite: 2 },
      },
    ]);

    const result = await new StepCodeParser(sessionsDir).parse();

    expect(
      result.buckets.find((bucket) => bucket.model === "step-5"),
    ).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      cachedTokens: 20,
      cacheCreationTokens: 30,
      totalTokens: 62,
    });
    expect(
      result.buckets.find((bucket) => bucket.model === "unknown"),
    ).toMatchObject({
      inputTokens: 11,
      outputTokens: 12,
      cachedTokens: 5,
      cacheCreationTokens: 17,
      totalTokens: 45,
    });
    expect(result.sessions[0]).toMatchObject({
      cacheCreationTokens: 47,
      totalTokens: 107,
    });
  });

  it("deduplicates forked entries while retaining reused ids at different times", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-forks-");
    const first = {
      type: "message",
      id: "reused",
      timestamp: "2026-12-01T12:00:01.000Z",
      message: {
        role: "assistant",
        model: "step-5",
        timestamp: Date.parse("2026-12-01T12:00:01.000Z"),
        usage: { input: 10 },
      },
    };
    const rows = [
      first,
      { ...first, timestamp: "2026-12-01T12:00:02.000Z" },
      { ...first, id: "separate" },
    ];
    writeSession(sessionsDir, "original", rows);
    writeSession(sessionsDir, "fork", rows);

    const result = await new StepCodeParser(sessionsDir).parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 30,
      totalTokens: 30,
    });
  });

  it("falls back to the entry timestamp when the message timestamp is invalid", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-time-");
    writeSession(sessionsDir, "fallback", [
      {
        type: "message",
        id: "assistant-1",
        timestamp: "2026-12-01T12:40:00.000Z",
        message: {
          role: "assistant",
          model: "step-5",
          timestamp: "not-a-date",
          usage: { input: 4 },
        },
      },
    ]);

    const result = await new StepCodeParser(sessionsDir).parse();

    expect(result.buckets[0]?.bucketStart).toBe("2026-12-01T12:30:00.000Z");
  });

  it("keeps valid records and marks malformed input partial", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-partial-");
    const filePath = writeSession(sessionsDir, "partial", [
      {
        type: "message",
        id: "good",
        timestamp: "2026-12-01T12:00:01.000Z",
        message: {
          role: "assistant",
          model: "step-5",
          usage: { input: 5 },
        },
      },
      {
        type: "message",
        id: "bad",
        timestamp: "2026-12-01T12:00:02.000Z",
        message: {
          role: "assistant",
          model: "step-5",
          usage: { input: -1 },
        },
      },
    ]);
    writeFileSync(filePath, `${readFileSync(filePath, "utf8")}\nnot json\n`);

    const result = await new StepCodeParser(sessionsDir).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]?.inputTokens).toBe(5);
  });

  it("reports the tool identity and missing installation", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-missing-");
    const parser = new StepCodeParser(join(sessionsDir, "nope"));

    expect(parser.tool.id).toBe("stepcode");
    expect(parser.tool.name).toBe("StepCode");
    expect(parser.isInstalled()).toBe(false);
    expect(parser.listSourceFiles()).toEqual([]);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });

  it("treats null optional usage fields as zero instead of marking partial", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-null-fields-");
    writeSession(sessionsDir, "null-fields", [
      {
        type: "message",
        id: "assistant-1",
        timestamp: "2026-12-01T12:00:01.000Z",
        message: {
          role: "assistant",
          model: "step-5",
          usage: {
            input: 12,
            output: 3,
            cacheRead: null,
            cacheWrite: null,
          },
        },
      },
    ]);

    const result = await new StepCodeParser(sessionsDir).parse();

    expect(result.partial).toBeUndefined();
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 12,
      outputTokens: 3,
      cachedTokens: 0,
      cacheCreationTokens: 0,
      totalTokens: 15,
    });
  });

  it("returns unknown for top-level session files and matches Windows drive prefixes case-insensitively", () => {
    expect(
      extractStepCodeProjectFromDir(
        "/tmp/sessions/session-1.jsonl",
        "/tmp/sessions",
      ),
    ).toBe("unknown");
    expect(
      extractStepCodeProjectFromDir(
        "C:\\Sessions\\%2Fwork%2FStepDemo\\session.jsonl",
        "c:\\sessions\\",
      ),
    ).toBe("StepDemo");
  });

  it("normalizes Unix-second timestamps, rejects <= 0 timestamps, strips UTF-8 BOM, and deduplicates forked user/zero-usage events", async () => {
    const sessionsDir = makeTempDir("tokenarena-stepcode-hardened-");
    const projectDir = join(sessionsDir, "workspace-step-demo");
    mkdirSync(projectDir, { recursive: true });
    const tsSeconds = Math.floor(Date.parse("2026-12-01T12:00:05.000Z") / 1000);

    const sharedRows = [
      {
        type: "message",
        id: "user-shared",
        timestamp: tsSeconds,
        message: { role: "user", content: "hi" },
      },
      {
        type: "message",
        id: "assistant-zero",
        timestamp: tsSeconds + 1,
        message: {
          role: "assistant",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
      {
        type: "message",
        id: "assistant-billed",
        timestamp: tsSeconds + 2,
        message: {
          role: "assistant",
          model: "step-5",
          usage: { input: 20, output: 5 },
        },
      },
    ];

    writeFileSync(
      join(projectDir, "orig.jsonl"),
      `\uFEFF${[
        {
          type: "session",
          id: "orig",
          cwd: "/work/step-demo",
          timestamp: 0,
        },
        ...sharedRows,
      ]
        .map((r) => JSON.stringify(r))
        .join("\n")}`,
    );

    // Forked file copies shared user, zero-usage assistant, and billed assistant rows
    writeFileSync(
      join(projectDir, "fork.jsonl"),
      [
        {
          type: "session",
          id: "fork",
          cwd: "/work/step-demo",
          timestamp: -1,
        },
        ...sharedRows,
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );

    const result = await new StepCodeParser(sessionsDir).parse();
    expect(result.partial).toBeUndefined();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      bucketStart: "2026-12-01T12:00:00.000Z",
      inputTokens: 20,
      outputTokens: 5,
      totalTokens: 25,
    });
    // Fork must NOT produce a phantom 0-token session or duplicate user/zero-usage messages
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      messageCount: 3,
      totalTokens: 25,
    });
  });
});
