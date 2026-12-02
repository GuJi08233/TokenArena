import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { ClaudeCodeParser } from "./claude-code";
import { ClaudeDesktopParser, getDesktopRoots } from "./claude-desktop";

const makeTempDir = useTempDirs("claude-desktop-test-");

function writeJsonl(path: string, rows: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"));
}

function assistantRow(
  {
    uuid,
    messageId = `msg-${uuid}`,
    requestId = `req-${uuid}`,
    timestamp = "2026-12-01T12:00:01Z",
    entrypoint,
    inputTokens = 100,
    outputTokens = 50,
    cacheReadTokens = 0,
    cacheCreationTokens = 0,
    stopReason,
  }: {
    uuid: string;
    messageId?: string;
    requestId?: string;
    timestamp?: string;
    entrypoint?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
    stopReason?: string;
  } = { uuid: "assistant-1" },
) {
  return {
    type: "assistant",
    uuid,
    timestamp,
    ...(entrypoint ? { entrypoint } : {}),
    requestId,
    message: {
      id: messageId,
      model: "claude-sonnet-4-5",
      stop_reason: stopReason,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_input_tokens: cacheReadTokens,
        cache_creation_input_tokens: cacheCreationTokens,
      },
    },
  };
}

function userRow(uuid: string, entrypoint?: string) {
  return {
    type: "user",
    uuid,
    timestamp: "2026-12-01T12:00:00Z",
    ...(entrypoint ? { entrypoint } : {}),
    message: { role: "user", content: "hello" },
  };
}

describe("ClaudeDesktopParser", () => {
  it("returns empty results when Desktop and Claude roots are missing", async () => {
    const home = makeTempDir();
    const parser = new ClaudeDesktopParser({
      homeDir: home,
      env: {},
      platform: "linux",
      desktopRoots: [join(home, "missing-desktop")],
      claudeRoots: [],
    });

    expect(parser.listSourceFiles()).toEqual([]);
    expect(parser.isInstalled()).toBe(false);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });

  it("scans Cowork projects, transcripts and sessions but not audit logs", async () => {
    const home = makeTempDir();
    const desktopRoot = join(home, "Desktop");
    const localDir = join(
      desktopRoot,
      "local-agent-mode-sessions",
      "account",
      "org",
      "local_session",
    );
    const claudeRoot = join(localDir, ".claude");
    const projectFile = join(
      claudeRoot,
      "projects",
      "-home-user-app",
      "main.jsonl",
    );
    const transcriptFile = join(
      claudeRoot,
      "transcripts",
      "transcript-only.jsonl",
    );
    const sessionFile = join(claudeRoot, "sessions", "session-only.jsonl");
    const auditFile = join(localDir, "audit.jsonl");
    const ignoredFile = join(
      desktopRoot,
      "local-agent-mode-sessions",
      "account",
      "org",
      "agent_not_local",
      ".claude",
      "projects",
      "-home-user-app",
      "ignored.jsonl",
    );
    writeJsonl(projectFile, [
      userRow("cowork-user"),
      assistantRow({
        uuid: "cowork-assistant",
        cacheReadTokens: 10,
        cacheCreationTokens: 5,
      }),
    ]);
    writeJsonl(transcriptFile, [userRow("transcript-user")]);
    writeJsonl(sessionFile, [
      {
        type: "assistant",
        uuid: "session-event",
        timestamp: "2026-12-01T12:02:00Z",
      },
    ]);
    writeJsonl(auditFile, [assistantRow({ uuid: "audit", inputTokens: 999 })]);
    writeJsonl(ignoredFile, [
      assistantRow({ uuid: "ignored", inputTokens: 999 }),
    ]);

    const parser = new ClaudeDesktopParser({
      desktopRoots: [desktopRoot],
      claudeRoots: [],
    });

    expect(parser.listSourceFiles().sort()).toEqual(
      [projectFile, transcriptFile, sessionFile].sort(),
    );
    const result = await parser.parse();
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "claude-desktop",
      project: "app",
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 10,
      cacheCreationTokens: 5,
      totalTokens: 165,
    });
    expect(result.sessions).toHaveLength(3);
  });

  it("folds Cowork subagent transcripts into the parent session", async () => {
    const home = makeTempDir();
    const desktopRoot = join(home, "Desktop");
    const projectsDir = join(
      desktopRoot,
      "local-agent-mode-sessions",
      "account",
      "org",
      "local_session",
      ".claude",
      "projects",
      "-home-user-app",
    );
    const parentFile = join(projectsDir, "parent-session.jsonl");
    const agentFile = join(
      projectsDir,
      "parent-session",
      "subagents",
      "agent-a.jsonl",
    );
    const workflowFile = join(
      projectsDir,
      "parent-session",
      "subagents",
      "workflows",
      "wf-1",
      "agent-b.jsonl",
    );
    writeJsonl(parentFile, [assistantRow({ uuid: "parent" })]);
    writeJsonl(agentFile, [
      assistantRow({ uuid: "agent", inputTokens: 10, outputTokens: 5 }),
    ]);
    writeJsonl(workflowFile, [
      assistantRow({ uuid: "workflow", inputTokens: 20, outputTokens: 10 }),
    ]);

    const parser = new ClaudeDesktopParser({
      desktopRoots: [desktopRoot],
      claudeRoots: [],
    });
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0].totalTokens).toBe(195);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "claude-desktop",
      project: "app",
      messageCount: 3,
      totalTokens: 195,
    });
  });

  it("accepts only Desktop entrypoints in standard Claude roots", async () => {
    const home = makeTempDir();
    const claudeRoot = join(home, ".claude");
    const file = join(claudeRoot, "projects", "-home-user-app", "mixed.jsonl");
    writeJsonl(file, [
      assistantRow({ uuid: "legacy", inputTokens: 100, outputTokens: 0 }),
      assistantRow({
        uuid: "cli",
        entrypoint: "cli",
        inputTokens: 200,
        outputTokens: 0,
      }),
      assistantRow({
        uuid: "desktop",
        entrypoint: "claude-desktop",
        inputTokens: 10,
        outputTokens: 0,
      }),
      assistantRow({
        uuid: "desktop-3p",
        entrypoint: "claude-desktop-3p",
        inputTokens: 20,
        outputTokens: 0,
      }),
      assistantRow({
        uuid: "other",
        entrypoint: "other",
        inputTokens: 300,
        outputTokens: 0,
      }),
    ]);

    const desktop = new ClaudeDesktopParser({
      desktopRoots: [join(home, "missing-desktop")],
      claudeRoots: [claudeRoot],
    });
    const desktopResult = await desktop.parse();
    expect(desktopResult.buckets).toHaveLength(1);
    expect(desktopResult.buckets[0].totalTokens).toBe(30);
    expect(desktopResult.sessions[0].messageCount).toBe(2);

    const code = new ClaudeCodeParser(() => [claudeRoot]);
    const codeResult = await code.parse();
    expect(codeResult.buckets).toHaveLength(1);
    expect(codeResult.buckets[0].totalTokens).toBe(600);
    expect(codeResult.sessions[0].messageCount).toBe(3);
  });

  it("does not let a Code-only project file hide a Desktop transcript", async () => {
    const home = makeTempDir();
    const claudeRoot = join(home, ".claude");
    writeJsonl(
      join(claudeRoot, "projects", "-home-user-app", "same-session.jsonl"),
      [assistantRow({ uuid: "code-only", entrypoint: "cli" })],
    );
    writeJsonl(join(claudeRoot, "transcripts", "same-session.jsonl"), [
      userRow("desktop-transcript", "claude-desktop"),
    ]);

    const parser = new ClaudeDesktopParser({
      desktopRoots: [join(home, "missing-desktop")],
      claudeRoots: [claudeRoot],
    });
    const result = await parser.parse();

    expect(result.buckets).toEqual([]);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({
      source: "claude-desktop",
      messageCount: 1,
      userMessageCount: 1,
    });
  });

  it("uses the shared cache TTL fallback and request snapshot selection", async () => {
    const home = makeTempDir();
    const claudeRoot = join(home, ".claude");
    const partial = assistantRow({
      uuid: "partial",
      messageId: "same-message",
      requestId: "same-request",
      timestamp: "2026-12-01T12:00:01Z",
      entrypoint: "claude-desktop",
      inputTokens: 100,
      outputTokens: 1,
      cacheReadTokens: 200,
    });
    const final = assistantRow({
      uuid: "final",
      messageId: "same-message",
      requestId: "same-request",
      timestamp: "2026-12-01T12:31:00Z",
      entrypoint: "claude-desktop",
      cacheReadTokens: 200,
      stopReason: "end_turn",
    });
    const finalRecord = JSON.parse(JSON.stringify(final));
    finalRecord.message.usage.cache_creation_input_tokens = undefined;
    finalRecord.message.usage.cache_creation = {
      ephemeral_5m_input_tokens: 20,
      ephemeral_1h_input_tokens: 10,
    };
    writeJsonl(join(claudeRoot, "projects", "-home-user-app", "cache.jsonl"), [
      partial,
      finalRecord,
    ]);

    const parser = new ClaudeDesktopParser({
      desktopRoots: [join(home, "missing-desktop")],
      claudeRoots: [claudeRoot],
    });
    const result = await parser.parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      cachedTokens: 200,
      cacheCreationTokens: 30,
      totalTokens: 380,
    });
  });

  it("honors CLAUDE_CONFIG_DIR for Desktop Code-tab records", async () => {
    const home = makeTempDir();
    const customRoot = join(home, "custom-claude");
    writeJsonl(join(customRoot, "projects", "-home-user-app", "custom.jsonl"), [
      assistantRow({
        uuid: "custom-desktop",
        entrypoint: "claude-desktop",
        inputTokens: 7,
        outputTokens: 3,
      }),
    ]);

    const parser = new ClaudeDesktopParser({
      homeDir: home,
      env: { CLAUDE_CONFIG_DIR: customRoot },
      platform: "linux",
      desktopRoots: [join(home, "missing-desktop")],
    });
    const result = await parser.parse();

    expect(result.buckets[0].totalTokens).toBe(10);
  });

  it("discovers macOS and Linux Desktop roots", () => {
    const home = makeTempDir();
    const macRoots = getDesktopRoots({}, home, "darwin");
    expect(macRoots).toEqual([
      join(home, "Library", "Application Support", "Claude"),
      join(home, "Library", "Application Support", "Claude-3p"),
    ]);

    const xdg = join(home, "xdg");
    expect(getDesktopRoots({ XDG_CONFIG_HOME: xdg }, home, "linux")).toEqual([
      join(xdg, "Claude"),
      join(xdg, "Claude-3p"),
    ]);
    expect(getDesktopRoots({}, home, "linux")).toEqual([
      join(home, ".config", "Claude"),
      join(home, ".config", "Claude-3p"),
    ]);
  });

  it("discovers Windows classic and MSIX Desktop roots", () => {
    const home = makeTempDir();
    const appData = join(home, "Roaming");
    const localAppData = join(home, "Local");
    const classicPackage = join(localAppData, "Packages", "Claude_test");
    const anthropicPackage = join(
      localAppData,
      "Packages",
      "AnthropicPBC.Claude_test",
    );
    mkdirSync(classicPackage, { recursive: true });
    mkdirSync(anthropicPackage, { recursive: true });

    const roots = getDesktopRoots(
      { APPDATA: appData, LOCALAPPDATA: localAppData },
      home,
      "win32",
    );

    expect(roots).toEqual(
      expect.arrayContaining([
        join(appData, "Claude"),
        join(appData, "Claude-3p"),
        join(localAppData, "Claude"),
        join(localAppData, "Claude-3p"),
        join(localAppData, "Claude-Data"),
        join(classicPackage, "LocalCache", "Roaming", "Claude"),
        join(anthropicPackage, "LocalCache", "Roaming", "Claude-3p"),
        join(localAppData, "Claude-Data", "claude_test"),
      ]),
    );
  });

  it.each([
    "Claude_test",
    "AnthropicPBC.Claude_test",
  ])("scans Cowork under the %s MSIX package", async (packageName) => {
    const home = makeTempDir();
    const localAppData = join(home, "Local");
    const desktopRoot = join(
      localAppData,
      "Packages",
      packageName,
      "LocalCache",
      "Roaming",
      "Claude-3p",
    );
    const file = join(
      desktopRoot,
      "local-agent-mode-sessions",
      "account",
      "org",
      "local_session",
      ".claude",
      "projects",
      "-home-user-app",
      "msix.jsonl",
    );
    writeJsonl(file, [
      assistantRow({ uuid: "msix", inputTokens: 9, outputTokens: 1 }),
    ]);

    const parser = new ClaudeDesktopParser({
      homeDir: home,
      env: { LOCALAPPDATA: localAppData },
      platform: "win32",
      claudeRoots: [],
    });

    expect(parser.listSourceFiles()).toEqual([file]);
    const result = await parser.parse();
    expect(result.buckets[0].totalTokens).toBe(10);
  });
});
