import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import {
  AgyParser,
  getAgyBrainRoots,
  modelFromSettingsChange,
  normalizeAgyModel,
} from "./agy";

const makeTempDir = useTempDirs("agy-test-");

function writeTranscript(
  brainRoot: string,
  sessionId: string,
  rows: Array<string | Record<string, unknown>>,
): string {
  const filePath = join(
    brainRoot,
    sessionId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    rows
      .map((row) => (typeof row === "string" ? row : JSON.stringify(row)))
      .join("\n"),
  );
  return filePath;
}

function userInput(
  stepIndex: number,
  content: string,
  createdAt = "2026-10-13T19:52:43Z",
): Record<string, unknown> {
  return {
    step_index: stepIndex,
    type: "USER_INPUT",
    status: "DONE",
    created_at: createdAt,
    content,
  };
}

function response({
  stepIndex = 1,
  status = "DONE",
  createdAt = "2026-10-13T19:52:44Z",
  model,
  input = 80,
  output = 12,
  cacheRead = 20,
  cacheWrite = 0,
}: {
  stepIndex?: number;
  status?: string;
  createdAt?: string;
  model?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
} = {}): Record<string, unknown> {
  return {
    step_index: stepIndex,
    type: "PLANNER_RESPONSE",
    status,
    created_at: createdAt,
    ...(model ? { model } : {}),
    input_tokens: input,
    output_tokens: output,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
  };
}

describe("AgyParser", () => {
  it("returns empty results and no files when every brain root is missing", async () => {
    const parser = new AgyParser({ homeDir: join(makeTempDir(), "missing") });

    expect(parser.listCacheInputs()).toEqual({ files: [], sqliteDbs: [] });
    expect(await parser.parse()).toEqual({ buckets: [], sessions: [] });
  });

  it("keeps fresh input and combined thinking output while mapping both cache counters", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-1", [
      userInput(0, "<USER_REQUEST>hello</USER_REQUEST>"),
      response({ input: 80, output: 12, cacheRead: 20, cacheWrite: 8 }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "agy",
      inputTokens: 80,
      outputTokens: 12,
      reasoningTokens: 0,
      cachedTokens: 20,
      cacheCreationTokens: 8,
      totalTokens: 120,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 1,
      totalTokens: 120,
    });
  });

  it("imports cache-only responses", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-1", [
      response({ input: 0, output: 0, cacheRead: 12, cacheWrite: 8 }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();

    expect(result.buckets[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 12,
      cacheCreationTokens: 8,
      totalTokens: 20,
    });
  });

  it("keeps only the latest row for a step and ignores unfinished responses", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-1", [
      response({ stepIndex: 1, status: "RUNNING", input: 10, output: 1 }),
      response({ stepIndex: 1, status: "DONE", input: 80, output: 12 }),
      response({ stepIndex: 1, status: "DONE", input: 90, output: 15 }),
      response({ stepIndex: 2, status: "RUNNING", input: 999, output: 999 }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 90,
      outputTokens: 15,
      totalTokens: 125,
    });
    expect(result.sessions[0].messageCount).toBe(1);
  });

  it("inherits Model Selection changes and lets an explicit response model win", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-1", [
      userInput(
        0,
        "The user changed setting `Model Selection` from None to Gemini 3.8 Flash (High). No need to comment",
      ),
      response({ stepIndex: 1 }),
      userInput(
        2,
        "The user changed setting `Model Selection` from Gemini 3.8 Flash (High) to Claude Opus 4.6 (Thinking).",
        "2026-10-13T19:53:00Z",
      ),
      response({ stepIndex: 3, createdAt: "2026-10-13T19:53:01Z" }),
      response({
        stepIndex: 4,
        createdAt: "2026-10-13T19:53:02Z",
        model: "gemini-4-argon-high",
      }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();
    const models = result.sessions[0].modelUsages.map((usage) => usage.model);

    expect(models).toEqual([
      "claude-opus-4.6-thinking",
      "gemini-3.8-flash-high",
      "gemini-4-argon-high",
    ]);
    expect(result.sessions[0].userMessageCount).toBe(0);
    expect(result.buckets).toHaveLength(3);
  });

  it("re-reads rewritten step counters without retaining the old snapshot", async () => {
    const brain = join(makeTempDir(), "brain");
    const parser = new AgyParser({ brainRoots: [brain] });
    writeTranscript(brain, "session-1", [response({ input: 80, output: 12 })]);
    expect((await parser.parse()).buckets[0].totalTokens).toBe(112);

    writeTranscript(brain, "session-1", [response({ input: 100, output: 30 })]);
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 30,
      totalTokens: 150,
    });
  });

  it("deduplicates the same session id across brain roots using root precedence", async () => {
    const first = join(makeTempDir(), "first");
    const second = join(makeTempDir(), "second");
    const selected = writeTranscript(first, "same-session", [
      response({ input: 10 }),
    ]);
    writeTranscript(second, "same-session", [response({ input: 999 })]);

    const parser = new AgyParser({ brainRoots: [first, second] });
    const result = await parser.parse();

    expect(parser.listCacheInputs().files).toEqual([selected]);
    expect(result.buckets[0].inputTokens).toBe(10);
  });

  it("discovers Gemini, CC Switch and T3CODE_HOME profiles", async () => {
    const home = makeTempDir();
    const customT3 = join(makeTempDir(), "custom-t3");
    const roots = [
      join(home, ".gemini", "antigravity-cli", "brain"),
      join(home, ".gemini", "antigravity", "brain"),
      join(home, ".gemini", "antigravity-ide", "brain"),
      join(home, ".gemini", "antigravity-acp", "brain"),
      join(home, ".cc-switch", "agy", "profile-a", "antigravity-cli", "brain"),
      join(
        customT3,
        "userdata",
        "providers",
        "antigravity",
        "custom",
        "antigravity-acp",
        "brain",
      ),
      join(
        customT3,
        "dev",
        "providers",
        "antigravity",
        "dev",
        "antigravity-acp",
        "brain",
      ),
    ];
    const expected: string[] = [];
    roots.forEach((root, index) => {
      expected.push(
        writeTranscript(root, `session-${index}`, [
          response({ input: index + 1 }),
        ]),
      );
    });

    const parser = new AgyParser({
      homeDir: home,
      env: { T3CODE_HOME: customT3 },
    });

    expect((parser.listCacheInputs().files ?? []).sort()).toEqual(
      expected.sort(),
    );
    expect(getAgyBrainRoots({ T3CODE_HOME: customT3 }, home)).toHaveLength(7);
  });

  it("uses the default T3 directory when T3CODE_HOME is unset", () => {
    const home = makeTempDir();
    const instances = [
      join(home, ".t3", "userdata", "providers", "antigravity", "user"),
      join(home, ".t3", "dev", "providers", "antigravity", "dev"),
    ];
    for (const instance of instances) mkdirSync(instance, { recursive: true });

    const roots = getAgyBrainRoots({}, home);
    expect(roots).toContain(join(instances[0], "antigravity-acp", "brain"));
    expect(roots).toContain(join(instances[1], "antigravity-acp", "brain"));
  });

  it("marks malformed JSONL as partial while retaining valid steps", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-1", [
      "{broken",
      response({ input: 80, output: 12 }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();

    expect(result.partial).toBe(true);
    expect(result.buckets[0].totalTokens).toBe(112);
  });

  it("lists only transcript_full.jsonl files plus conversation_summaries.db and companion conversation DBs", () => {
    const channelDir = makeTempDir();
    const brain = join(channelDir, "brain");
    const transcript = writeTranscript(brain, "session-1", [response()]);
    writeFileSync(join(brain, "session-1", "other.jsonl"), "{}\n");
    const summariesDb = join(channelDir, "conversation_summaries.db");
    writeFileSync(summariesDb, "");
    const companionDb = join(channelDir, "conversations", "session-1.db");
    mkdirSync(dirname(companionDb), { recursive: true });
    writeFileSync(companionDb, "");

    expect(new AgyParser({ brainRoots: [brain] }).listCacheInputs()).toEqual({
      files: [transcript],
      sqliteDbs: [summariesDb, companionDb].sort(),
    });
  });

  it("parses backticked model selection notices and normalizes display names", () => {
    expect(
      modelFromSettingsChange(
        "The user changed setting `Model Selection` from None to `Gemini 3.8 Flash (High)`.",
      ),
    ).toBe("Gemini 3.8 Flash (High)");
    expect(normalizeAgyModel("Gemini 3.8 Flash (High)")).toBe(
      "gemini-3.8-flash-high",
    );
    expect(normalizeAgyModel("gemini-4-argon-high")).toBe(
      "gemini-4-argon-high",
    );
  });

  it("skips Desktop brain transcripts already owned by antigravity conversation DBs while keeping CLI transcripts", async () => {
    const home = makeTempDir();
    const desktopBrain = join(home, ".gemini", "antigravity", "brain");
    const desktopConversations = join(
      home,
      ".gemini",
      "antigravity",
      "conversations",
    );
    const cliBrain = join(home, ".gemini", "antigravity-cli", "brain");
    const cliConversations = join(
      home,
      ".gemini",
      "antigravity-cli",
      "conversations",
    );

    mkdirSync(desktopConversations, { recursive: true });
    writeFileSync(join(desktopConversations, "owned-by-desktop.db"), "");
    writeTranscript(desktopBrain, "owned-by-desktop", [
      response({ input: 500, output: 50 }),
    ]);

    // When only Desktop-owned conversations exist, agy reports not installed.
    const desktopOnlyParser = new AgyParser({ homeDir: home, env: {} });
    expect(desktopOnlyParser.listCacheInputs()).toEqual({
      files: [],
      sqliteDbs: [],
    });
    expect(desktopOnlyParser.isInstalled()).toBe(false);
    expect(await desktopOnlyParser.parse()).toEqual({
      buckets: [],
      sessions: [],
    });

    // An orphaned Desktop transcript without a DB and a CLI transcript with its
    // own CLI DB are both kept.
    const orphanTranscript = writeTranscript(desktopBrain, "orphan-desktop", [
      response({ input: 10, output: 2 }),
    ]);
    mkdirSync(cliConversations, { recursive: true });
    const cliDb = join(cliConversations, "cli-session.db");
    writeFileSync(cliDb, "");
    const cliTranscript = writeTranscript(cliBrain, "cli-session", [
      response({ input: 20, output: 4 }),
    ]);

    const parser = new AgyParser({ homeDir: home, env: {} });
    expect(parser.isInstalled()).toBe(true);
    expect((parser.listCacheInputs().files ?? []).sort()).toEqual(
      [orphanTranscript, cliTranscript].sort(),
    );
    expect(parser.listCacheInputs().sqliteDbs).toEqual([cliDb]);
    const result = await parser.parse();
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 30,
      outputTokens: 6,
    });
  });

  it("handles combined USER_REQUEST + USER_SETTINGS_CHANGE turns without dropping user prompts or spoofing models", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-1", [
      {
        ...userInput(
          0,
          "<USER_REQUEST>\nhello\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh). No need to comment.\n</USER_SETTINGS_CHANGE>",
        ),
        cwd: "C:\\work\\MyProject\\",
      },
      response({ stepIndex: 1, input: 40, output: 10 }),
      userInput(
        2,
        "<USER_REQUEST>\nPlease fix Model Selection from Foo to Bar in parser\n</USER_REQUEST>",
        "2026-10-13T19:53:00Z",
      ),
      response({
        stepIndex: 3,
        createdAt: "2026-10-13T19:53:01Z",
        input: 20,
        output: 5,
      }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      model: "gemini-4-neon-xhigh",
      project: "MyProject",
      inputTokens: 60,
      outputTokens: 15,
    });
    expect(result.sessions[0]).toMatchObject({
      userMessageCount: 2,
      messageCount: 4,
    });
    expect(
      modelFromSettingsChange("Model Selection from Foo to Bar"),
    ).toBeNull();
  });

  it("marks zero/out-of-range timestamps as partial instead of emitting 1970-01-01", async () => {
    const brain = join(makeTempDir(), "brain");
    writeTranscript(brain, "session-bad-ts", [
      { ...response({ stepIndex: 1, input: 100 }), created_at: 0 },
      response({ stepIndex: 2, input: 50, output: 10 }),
    ]);

    const result = await new AgyParser({ brainRoots: [brain] }).parse();
    expect(result.partial).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].inputTokens).toBe(50);
  });
});
