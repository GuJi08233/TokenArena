import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { getRaftSessionDirs, getRaftSlockHome, RaftParser } from "./raft";

const makeTempDir = useTempDirs();

function writeSession(directory: string, name: string, rows: unknown[]) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${name}.jsonl`),
    [
      {
        type: "session",
        id: name,
        cwd: "/work/raft-project",
        timestamp: "2026-03-26T10:00:00Z",
      },
      ...rows,
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
}

function assistantRow(id: string, input = 1) {
  return {
    type: "message",
    id,
    timestamp: "2026-03-26T10:00:01Z",
    message: {
      role: "assistant",
      model: "raft-model",
      usage: { input, output: 1 },
    },
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("RaftParser", () => {
  it("scans both Pi session stores for every agent and keeps all five token categories", async () => {
    const slockHome = join(makeTempDir("tokenarena-raft-"), "slock");
    const piSessions = join(slockHome, "agents", "agent-a", ".pi-sessions");
    const builtinSessions = join(
      slockHome,
      "agents",
      "agent-b",
      ".builtin-sessions",
    );
    const piFile = join(piSessions, "pi.jsonl");
    const builtinFile = join(builtinSessions, "builtin.jsonl");

    writeSession(piSessions, "pi", [
      {
        type: "message",
        id: "raft-five-tokens",
        timestamp: "2026-03-26T10:00:01Z",
        message: {
          role: "assistant",
          model: "raft-model",
          usage: {
            input: 11,
            output: 17,
            reasoningOutputTokens: 7,
            cacheRead: 13,
            cacheWrite: 19,
          },
        },
      },
    ]);
    writeSession(builtinSessions, "builtin", [assistantRow("builtin", 2)]);
    writeSession(join(slockHome, "runtime-sessions"), "handoff", [
      assistantRow("ignored-handoff", 100),
    ]);
    writeSession(join(piSessions, "nested"), "ignored-nested", [
      assistantRow("ignored-nested", 100),
    ]);
    writeFileSync(join(piSessions, "ignored.txt"), "not a session");

    const parser = new RaftParser(slockHome);
    const result = await parser.parse();

    expect(getRaftSessionDirs(slockHome)).toEqual(
      expect.arrayContaining([piSessions, builtinSessions]),
    );
    expect(parser.listSourceFiles()).toEqual(
      expect.arrayContaining([piFile, builtinFile]),
    );
    expect(parser.listSourceFiles()).toHaveLength(2);
    expect(parser.isInstalled()).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "raft",
      model: "raft-model",
      project: "raft-project",
      inputTokens: 13,
      outputTokens: 11,
      reasoningTokens: 7,
      cachedTokens: 13,
      cacheCreationTokens: 19,
      totalTokens: 63,
    });
  });

  it("deduplicates forked requests across session stores", async () => {
    const slockHome = makeTempDir("tokenarena-raft-forks-");
    const piSessions = join(slockHome, "agents", "agent-a", ".pi-sessions");
    const builtinSessions = join(
      slockHome,
      "agents",
      "agent-a",
      ".builtin-sessions",
    );
    const rows = [assistantRow("shared-request", 10)];
    writeSession(piSessions, "original", rows);
    writeSession(builtinSessions, "fork", rows);

    const result = await new RaftParser(slockHome).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 10,
      outputTokens: 1,
      totalTokens: 11,
    });
  });

  it("uses SLOCK_HOME for the default constructor and expands home paths", async () => {
    const slockHome = join(makeTempDir("tokenarena-raft-env-"), "custom-slock");
    vi.stubEnv("SLOCK_HOME", slockHome);
    const parser = new RaftParser();
    const sessions = join(slockHome, "agents", "agent", ".pi-sessions");
    writeSession(sessions, "after-construction", [assistantRow("env", 4)]);

    expect(parser.tool.dataDir).toBe(slockHome);
    expect(parser.listSourceFiles()).toEqual([
      join(sessions, "after-construction.jsonl"),
    ]);
    expect((await parser.parse()).buckets[0]?.totalTokens).toBe(5);
    expect(getRaftSlockHome({ SLOCK_HOME: "~/custom-slock" })).toBe(
      join(homedir(), "custom-slock"),
    );
    expect(getRaftSlockHome({ SLOCK_HOME: "   " })).toBe(
      join(homedir(), ".slock"),
    );
  });

  it("returns empty results when Raft directories are missing", async () => {
    const parser = new RaftParser(
      join(makeTempDir("tokenarena-raft-missing-"), "missing"),
    );

    expect(getRaftSessionDirs(parser.tool.dataDir)).toEqual([]);
    expect(parser.listSourceFiles()).toEqual([]);
    expect(parser.isInstalled()).toBe(false);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });

  it("propagates partial when agents directory or an agent session directory fails readdirSync", async () => {
    const badAgentsHome = join(makeTempDir("tokenarena-raft-bad-agents-"), "s");
    mkdirSync(badAgentsHome, { recursive: true });
    // Regular file at agents path forces ENOTDIR from readdirSync reliably across OS/users.
    writeFileSync(join(badAgentsHome, "agents"), "not a directory");

    const badAgentsResult = await new RaftParser(badAgentsHome).parse();
    expect(badAgentsResult).toEqual({
      buckets: [],
      sessions: [],
      partial: true,
    });

    const mixedHome = join(makeTempDir("tokenarena-raft-mixed-"), "s");
    const badAgentDir = join(mixedHome, "agents", "agent-bad");
    mkdirSync(badAgentDir, { recursive: true });
    writeFileSync(join(badAgentDir, ".pi-sessions"), "not a directory");
    const goodSessions = join(
      mixedHome,
      "agents",
      "agent-good",
      ".pi-sessions",
    );
    writeSession(goodSessions, "good", [assistantRow("good-1", 8)]);

    const mixedResult = await new RaftParser(mixedHome).parse();
    expect(mixedResult.partial).toBe(true);
    expect(mixedResult.buckets).toHaveLength(1);
    expect(mixedResult.buckets[0]?.totalTokens).toBe(9);
  });
});
