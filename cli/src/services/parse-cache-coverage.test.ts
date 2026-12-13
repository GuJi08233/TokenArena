import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { IParser } from "../parsers/types";
import { useTempDirs } from "../testing/temp-dir";

const mocks = vi.hoisted(() => ({ home: "" }));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => mocks.home };
});

const readPaths: string[] = [];

vi.mock("../infrastructure/fs/utils", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../infrastructure/fs/utils")>();
  return {
    ...actual,
    readFileSafe: (path: string) => {
      readPaths.push(path);
      return actual.readFileSafe(path);
    },
  };
});

const makeTempDir = useTempDirs("tokenarena-scan-");

function writeJsonl(path: string, lines: unknown[]) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n"));
}

async function expectParseCacheCoverage(parser: IParser) {
  readPaths.length = 0;
  await parser.parse();
  const cacheInputs = parser.listCacheInputs?.();
  const listed = new Set([
    ...(parser.listSourceFiles?.() ?? []),
    ...(cacheInputs?.files ?? []),
    ...(cacheInputs?.sqliteDbs ?? []),
  ]);

  expect(readPaths.length).toBeGreaterThan(0);
  for (const path of readPaths) {
    expect(listed).toContain(path);
  }
}

/**
 * `listSourceFiles()` is what the parse cache fingerprints. If `parse()` reads a
 * file the list omits, a change to that file leaves the fingerprint unchanged
 * and a stale result gets replayed — and since the upload treats each tool's
 * buckets as a complete snapshot, that silently overwrites correct remote data.
 * So the list has to cover every read.
 */
describe("listSourceFiles covers everything parse reads", () => {
  beforeAll(() => {
    mocks.home = makeTempDir();
  });

  it("claude-code", async () => {
    const root = join(mocks.home, ".claude");
    const message = (id: string) => ({
      type: "assistant",
      uuid: id,
      timestamp: "2026-04-01T12:00:00.000Z",
      requestId: `req-${id}`,
      message: {
        id: `msg-${id}`,
        model: "claude-sonnet-4",
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    });

    mkdirSync(join(root, "projects", "-home-user-app"), { recursive: true });
    writeJsonl(join(root, "projects", "-home-user-app", "session-a.jsonl"), [
      message("a"),
    ]);
    mkdirSync(join(root, "transcripts"), { recursive: true });
    writeJsonl(join(root, "transcripts", "session-b.jsonl"), [message("b")]);
    mkdirSync(join(root, "sessions"), { recursive: true });
    writeJsonl(join(root, "sessions", "session-c.jsonl"), [message("c")]);

    await import("../parsers/claude-code");
    const { getParser } = await import("../parsers/registry");
    const parser = getParser("claude-code");
    if (!parser?.listSourceFiles) throw new Error("expected listSourceFiles");

    readPaths.length = 0;
    await parser.parse();
    const listed = new Set(parser.listSourceFiles());

    expect(readPaths.length).toBeGreaterThan(0);
    for (const path of readPaths) {
      expect(listed).toContain(path);
    }
  });

  it("codex", async () => {
    const sessions = join(mocks.home, ".codex", "sessions");
    const archived = join(mocks.home, ".codex", "archived_sessions");

    mkdirSync(sessions, { recursive: true });
    writeJsonl(join(sessions, "rollout-1.jsonl"), [
      { type: "session_meta", payload: { id: "t1", cwd: "/home/user/app" } },
    ]);
    mkdirSync(archived, { recursive: true });
    writeJsonl(join(archived, "rollout-2.jsonl"), [
      { type: "session_meta", payload: { id: "t2", cwd: "/home/user/app" } },
    ]);

    const { CodexParser } = await import("../parsers/codex");
    const parser = new CodexParser(sessions, archived);

    readPaths.length = 0;
    await parser.parse();
    const listed = new Set(parser.listSourceFiles());

    expect(readPaths.length).toBeGreaterThan(0);
    for (const path of readPaths) {
      expect(listed).toContain(path);
    }
  });

  it("snow", async () => {
    const usage = join(mocks.home, ".snow", "usage", "2026-07-11");
    const sessions = join(
      mocks.home,
      ".snow",
      "sessions",
      "demo-abc123",
      "20260711",
    );
    const subagents = join(sessions, "subagent");

    mkdirSync(usage, { recursive: true });
    writeJsonl(join(usage, "usage-001.jsonl"), [
      {
        model: "gpt-5",
        inputTokens: 10,
        outputTokens: 2,
        timestamp: "2026-07-11T13:10:00.000Z",
      },
    ]);
    mkdirSync(subagents, { recursive: true });
    writeFileSync(
      join(sessions, "session-1.json"),
      JSON.stringify({
        id: "session-1",
        projectPath: "/code/demo",
        messages: [{ role: "user", timestamp: 1783785917983 }],
      }),
    );
    // The subagent directory is skipped by the parser, so it must not appear in
    // the list either.
    const subagentRecord = join(subagents, "session-1.json");
    writeFileSync(
      subagentRecord,
      JSON.stringify([{ id: "sub-1", messages: [] }]),
    );

    const { SnowParser } = await import("../parsers/snow");
    const parser = new SnowParser(join(mocks.home, ".snow"));

    readPaths.length = 0;
    await parser.parse();
    const listed = new Set(parser.listSourceFiles());

    expect(readPaths.length).toBeGreaterThan(0);
    for (const path of readPaths) {
      expect(listed).toContain(path);
    }
    expect(listed).not.toContain(subagentRecord);
  });

  it("stepcode", async () => {
    const sessions = join(mocks.home, ".stepcode", "agent", "sessions");
    const sessionFile = join(
      sessions,
      "workspace-step-demo",
      "session-1.jsonl",
    );
    writeJsonl(sessionFile, [
      {
        type: "session",
        id: "session-1",
        cwd: "/work/step-demo",
        timestamp: "2026-12-01T12:00:00Z",
      },
      {
        type: "message",
        id: "assistant-1",
        timestamp: "2026-12-01T12:00:01Z",
        message: {
          role: "assistant",
          model: "step-5",
          usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 },
        },
      },
    ]);

    const { StepCodeParser } = await import("../parsers/stepcode");
    const parser = new StepCodeParser(sessions);

    readPaths.length = 0;
    await parser.parse();
    const listed = new Set(parser.listSourceFiles());

    expect(readPaths.length).toBeGreaterThan(0);
    for (const path of readPaths) {
      expect(listed).toContain(path);
    }
  });

  it("qoder-cn", async () => {
    const configDir = join(mocks.home, ".qoder-cn");
    writeJsonl(join(configDir, "projects", "-home-user-app", "s1.jsonl"), [
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-12-01T12:00:00.000Z",
        message: {
          id: "m1",
          model: "qoder-cn-model",
          usage: { input_tokens: 10, output_tokens: 2 },
        },
      },
    ]);

    const { QoderCnParser } = await import("../parsers/qoder-cn");
    await expectParseCacheCoverage(new QoderCnParser(configDir));
  });

  it("raft", async () => {
    const slockHome = join(mocks.home, ".slock");
    writeJsonl(
      join(slockHome, "agents", "agent-1", ".pi-sessions", "s1.jsonl"),
      [
        {
          type: "session",
          id: "s1",
          cwd: "/work/raft",
          timestamp: "2026-12-01T12:00:00.000Z",
        },
        {
          type: "message",
          id: "m1",
          timestamp: "2026-12-01T12:00:01.000Z",
          message: {
            role: "assistant",
            model: "pi-model",
            usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 },
          },
        },
      ],
    );

    const { RaftParser } = await import("../parsers/raft");
    await expectParseCacheCoverage(new RaftParser(slockHome));
  });

  it("cindy", async () => {
    const configDir = join(mocks.home, ".config");
    writeJsonl(
      join(configDir, "Cindy", "pi-agent-home", "sessions", "s1.jsonl"),
      [
        {
          type: "session",
          id: "s1",
          cwd: "/work/cindy",
          timestamp: "2026-12-01T12:00:00.000Z",
        },
        {
          type: "message",
          id: "m1",
          timestamp: "2026-12-01T12:00:01.000Z",
          message: {
            role: "assistant",
            model: "pi-model",
            usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 },
          },
        },
      ],
    );

    const { CindyParser } = await import("../parsers/cindy");
    await expectParseCacheCoverage(new CindyParser(configDir));
  });

  it.each([
    ["workbuddy", "workbuddy"],
    ["workbuddy-ai", "workbuddy-ai"],
    ["codebuddy", "codebuddy"],
  ] as const)("%s", async (id, directory) => {
    const projectsDir = join(mocks.home, directory, "projects");
    writeJsonl(join(projectsDir, "project", "s1.jsonl"), [
      {
        id: "a1",
        sessionId: "s1",
        timestamp: Date.parse("2026-12-01T12:00:00.000Z"),
        type: "message",
        role: "assistant",
        cwd: "/work/project",
        providerData: {
          model: "buddy-model",
          messageId: "m1",
          stepSeq: 1,
          rawUsage: { prompt_tokens: 10, completion_tokens: 2 },
        },
      },
    ]);

    if (id === "workbuddy") {
      const { WorkBuddyParser } = await import("../parsers/workbuddy");
      await expectParseCacheCoverage(new WorkBuddyParser(projectsDir));
    } else if (id === "workbuddy-ai") {
      const { WorkBuddyAIParser } = await import("../parsers/workbuddy-ai");
      await expectParseCacheCoverage(new WorkBuddyAIParser(projectsDir));
    } else {
      const { CodeBuddyParser } = await import("../parsers/codebuddy");
      await expectParseCacheCoverage(new CodeBuddyParser(projectsDir));
    }
  });

  it("liveagent", async () => {
    const dataDir = join(mocks.home, ".liveagent");
    writeJsonl(join(dataDir, "sessions", "project", "s1", "session.jsonl"), [
      {
        type: "session_meta",
        payload: {
          id: "s1",
          cwd: "/work/liveagent",
          model: "live-model",
          provider: "provider",
          usage_in: 10,
          usage_out: 2,
        },
      },
      {
        type: "message",
        payload: {
          seq: 1,
          message: {
            id: "m1",
            role: "assistant",
            sent_at: "2026-12-01T12:00:01.000Z",
            model: "live-model @ provider",
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          },
        },
      },
    ]);

    const { LiveAgentParser } = await import("../parsers/liveagent");
    await expectParseCacheCoverage(new LiveAgentParser(dataDir));
  });

  it("claude-desktop", async () => {
    const desktopRoot = join(mocks.home, "Claude");
    const claudeRoot = join(mocks.home, ".claude-desktop-code");
    writeJsonl(
      join(
        desktopRoot,
        "local-agent-mode-sessions",
        "account",
        "org",
        "local_1",
        ".claude",
        "projects",
        "-home-user-app",
        "s1.jsonl",
      ),
      [
        {
          type: "assistant",
          uuid: "a1",
          timestamp: "2026-12-01T12:00:00.000Z",
          message: {
            id: "m1",
            model: "claude-desktop-model",
            usage: { input_tokens: 10, output_tokens: 2 },
          },
        },
      ],
    );
    writeJsonl(join(claudeRoot, "projects", "-home-user-code", "s2.jsonl"), [
      {
        type: "assistant",
        uuid: "a2",
        entrypoint: "claude-desktop",
        timestamp: "2026-12-01T12:01:00.000Z",
        message: {
          id: "m2",
          model: "claude-desktop-model",
          usage: { input_tokens: 8, output_tokens: 4 },
        },
      },
    ]);

    const { ClaudeDesktopParser } = await import("../parsers/claude-desktop");
    await expectParseCacheCoverage(
      new ClaudeDesktopParser({
        desktopRoots: [desktopRoot],
        claudeRoots: [claudeRoot],
      }),
    );
  });

  it("agy", async () => {
    const brain = join(mocks.home, ".gemini", "antigravity-cli", "brain");
    writeJsonl(
      join(brain, "s1", ".system_generated", "logs", "transcript_full.jsonl"),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          status: "DONE",
          created_at: "2026-12-01T12:00:00.000Z",
          content: "<USER_REQUEST>hello</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-01T12:00:01.000Z",
          input_tokens: 10,
          output_tokens: 2,
          cache_read_tokens: 3,
          cache_write_tokens: 4,
        },
      ],
    );

    const { AgyParser } = await import("../parsers/agy");
    await expectParseCacheCoverage(new AgyParser({ brainRoots: [brain] }));
  });

  it("gsd", async () => {
    const sessions = join(mocks.home, ".gsd", "sessions");
    writeJsonl(join(sessions, "proj", "s1.jsonl"), [
      { type: "session", id: "s1", cwd: "/work/gsd" },
      {
        type: "message",
        id: "m1",
        timestamp: "2026-12-01T12:00:01Z",
        message: {
          role: "assistant",
          model: "gsd-model",
          usage: { input: 10, output: 5 },
        },
      },
    ]);
    const { GsdParser } = await import("../parsers/gsd");
    await expectParseCacheCoverage(new GsdParser(sessions));
  });

  it("oh-my-pi", async () => {
    const sessions = join(mocks.home, ".omp", "agent", "sessions");
    writeJsonl(join(sessions, "proj", "s1.jsonl"), [
      { type: "session", id: "s1", cwd: "/work/omp" },
      {
        type: "message",
        id: "m1",
        timestamp: "2026-12-01T12:00:01Z",
        message: {
          role: "assistant",
          model: "omp-model",
          usage: { input: 10, output: 5 },
        },
      },
    ]);
    const { OhMyPiParser } = await import("../parsers/oh-my-pi");
    await expectParseCacheCoverage(new OhMyPiParser(sessions));
  });

  it("kimi-code", async () => {
    const sessionsDir = join(mocks.home, ".kimi-code", "sessions");
    const configPath = join(mocks.home, ".kimi-code", "workspaces.json");
    mkdirSync(join(sessionsDir, "hash1", "s1", "agents", "main"), {
      recursive: true,
    });
    writeFileSync(
      configPath,
      JSON.stringify({ workspaces: { hash1: { name: "demo" } } }),
    );
    writeJsonl(
      join(sessionsDir, "hash1", "s1", "agents", "main", "wire.jsonl"),
      [
        {
          type: "usage.record",
          time: Date.parse("2026-12-01T12:00:01Z"),
          model: "kimi-k2",
          usage: { input_other: 10, output: 5 },
        },
      ],
    );
    const { KimiCodeParser } = await import("../parsers/kimi-code");
    await expectParseCacheCoverage(
      new KimiCodeParser({ sessionsDir, configPath }),
    );
  });

  it("qwen-code", async () => {
    const dataDir = join(mocks.home, ".qwen", "tmp");
    writeJsonl(join(dataDir, "proj", "chats", "s1.jsonl"), [
      {
        type: "assistant",
        timestamp: "2026-12-01T12:00:01Z",
        model: "qwen3",
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
      },
    ]);
    const { QwenCodeParser } = await import("../parsers/qwen-code");
    await expectParseCacheCoverage(new QwenCodeParser(dataDir));
  });

  it("droid", async () => {
    const dataDir = join(mocks.home, ".factory", "sessions");
    const sessionFile = join(dataDir, "-work-demo", "s1.jsonl");
    writeJsonl(sessionFile, [
      {
        type: "message",
        timestamp: "2026-12-01T12:00:01Z",
        message: { role: "assistant" },
      },
    ]);
    writeFileSync(
      join(dataDir, "-work-demo", "s1.settings.json"),
      JSON.stringify({
        model: "droid-1",
        tokenUsage: { inputTokens: 10, outputTokens: 5 },
      }),
    );
    const { DroidParser } = await import("../parsers/droid");
    await expectParseCacheCoverage(new DroidParser(dataDir));
  });

  it("grok-build", async () => {
    const dataDir = join(mocks.home, ".grok", "sessions");
    const sessionDir = join(dataDir, "work%2Fdemo", "s1");
    writeJsonl(join(sessionDir, "updates.jsonl"), [
      {
        method: "session/update",
        timestamp: 1796126401,
        params: {
          update: {
            sessionUpdate: "turn_completed",
            usage: { inputTokens: 10, outputTokens: 5 },
          },
        },
      },
    ]);
    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({ current_model_id: "grok-4" }),
    );
    const { GrokBuildParser } = await import("../parsers/grok-build");
    await expectParseCacheCoverage(new GrokBuildParser(dataDir));
  });

  it("letcode", async () => {
    const sessionsDir = join(mocks.home, ".config", "letcode", "sessions");
    writeJsonl(join(sessionsDir, "s1.jsonl"), [
      {
        kind: "llm_request_telemetry",
        phase: "completed",
        timestamp_ms: Date.parse("2026-12-01T12:00:01Z"),
        model: "let-1",
        provider_input_tokens: 10,
        provider_output_tokens: 5,
      },
    ]);
    const { LetcodeParser } = await import("../parsers/letcode");
    await expectParseCacheCoverage(new LetcodeParser(sessionsDir));
  });

  it("atomcode", async () => {
    const sessionsDir = join(mocks.home, ".atomcode", "sessions");
    writeJsonl(join(sessionsDir, "s1.jsonl"), [
      {
        ts: Date.parse("2026-12-01T12:00:01Z"),
        assistant: true,
        usage: { prompt: 10, completion: 5 },
      },
    ]);
    writeFileSync(
      join(sessionsDir, "s1.meta"),
      JSON.stringify({
        working_dir: "/work/atom",
        turn_stats: [{ model_usage: [{ model_id: "atom-1" }] }],
      }),
    );
    const { AtomCodeParser } = await import("../parsers/atomcode");
    await expectParseCacheCoverage(new AtomCodeParser(sessionsDir));
  });

  it("qwenpaw", async () => {
    const usagePath = join(mocks.home, ".qwenpaw", "token_usage.json");
    const workspacePath = join(mocks.home, ".qwenpaw", "workspace");
    mkdirSync(join(workspacePath, "demo", "sessions"), { recursive: true });
    writeFileSync(
      usagePath,
      JSON.stringify({
        "2026-12-01": {
          "qwen-1": { prompt_tokens: 10, completion_tokens: 5 },
        },
      }),
    );
    writeFileSync(
      join(workspacePath, "demo", "chats.json"),
      JSON.stringify({ version: 1, chats: [{ session_id: "s1" }] }),
    );
    writeFileSync(
      join(workspacePath, "demo", "sessions", "web_s1.json"),
      JSON.stringify({
        agent: {
          memory: {
            content: [
              [
                {
                  id: "m1",
                  role: "user",
                  timestamp: "2026-12-01T12:00:00Z",
                  content: [],
                },
                {},
              ],
            ],
          },
        },
      }),
    );
    const { QwenPawParser } = await import("../parsers/qwenpaw");
    await expectParseCacheCoverage(
      new QwenPawParser({ usagePath, workspacePath }),
    );
  });

  it("mothx", async () => {
    const configDir = join(mocks.home, ".mothx");
    const sessionDir = join(configDir, "custom-sessions");
    const eventDir = join(sessionDir, "event-store", "s1");
    mkdirSync(join(eventDir, "segments"), { recursive: true });
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({ sessionDir: "custom-sessions" }),
    );
    writeFileSync(
      join(eventDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        active: ["segments/0001.jsonl"],
      }),
    );
    writeJsonl(join(eventDir, "segments", "0001.jsonl"), [
      {
        kind: "batch_begin",
        batchId: "b1",
        seqFrom: 1,
        seqTo: 2,
        count: 2,
      },
      {
        kind: "event",
        batchId: "b1",
        seq: 1,
        sessionId: "s1",
        runId: "run_1",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-01T12:00:00Z",
          message: {
            role: "user",
            content: "hi",
            timestamp: "2026-12-01T12:00:00Z",
          },
        },
        createdAt: "2026-12-01T12:00:00Z",
      },
      {
        kind: "event",
        batchId: "b1",
        seq: 2,
        sessionId: "s1",
        runId: "run_1",
        eventKind: "message",
        payload: {
          type: "message",
          timestamp: "2026-12-01T12:00:05Z",
          message: {
            role: "assistant",
            timestamp: "2026-12-01T12:00:05Z",
            usage: {
              input: 100,
              output: 20,
              cacheRead: 40,
              cacheWrite: 0,
              totalTokens: 120,
            },
          },
        },
        createdAt: "2026-12-01T12:00:05Z",
      },
      {
        kind: "batch_footer",
        batchId: "b1",
        seqFrom: 1,
        seqTo: 2,
        count: 2,
      },
    ]);
    writeFileSync(join(sessionDir, "sessions.db"), "");
    const { MothxParser } = await import("../parsers/mothx");
    const parser = new MothxParser(
      () => configDir,
      async <TRow>(_dbPath: string, query: string): Promise<TRow[]> => {
        if (query.includes("sqlite_master")) {
          return [
            { name: "sessions" },
            { name: "session_runs" },
            { name: "request_stats" },
          ] as TRow[];
        }
        if (query.includes("FROM sessions")) {
          return [
            {
              id: "s1",
              cwd: "/work/demo",
              timestamp: "2026-12-01T12:00:00Z",
              seedLength: 0,
              contentStore: "event_store",
            },
          ] as TRow[];
        }
        if (query.includes("FROM request_stats")) {
          return [
            {
              id: 1,
              timestamp: "2026-12-01T12:00:05.010Z",
              sessionId: "s1",
              protocol: "openai-chat",
              model: "magpie/gpt-6-astra",
              inputTokens: 100,
              outputTokens: 20,
              totalTokens: 120,
              durationMs: 5000,
            },
          ] as TRow[];
        }
        return [] as TRow[];
      },
    );
    await expectParseCacheCoverage(parser);
  });
});
