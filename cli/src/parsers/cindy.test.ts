import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTempDirs } from "../testing/temp-dir";
import { CindyParser, getCindyConfigDir, getCindySessionDirs } from "./cindy";

const makeTempDir = useTempDirs();

function writeSession(directory: string, name: string, rows: unknown[]) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${name}.jsonl`),
    [
      {
        type: "session",
        id: name,
        cwd: "/work/cindy-project",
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
      model: "cindy-model",
      usage: { input, output: 1 },
    },
  };
}

describe("Cindy path resolution", () => {
  it("uses the platform user configuration directory", () => {
    expect(
      getCindyConfigDir(
        { APPDATA: "C:\\roaming", XDG_CONFIG_HOME: "/xdg" },
        "win32",
      ),
    ).toBe("C:\\roaming");
    expect(getCindyConfigDir({ APPDATA: "  " }, "win32")).toBe(
      join(homedir(), "AppData", "Roaming"),
    );
    expect(getCindyConfigDir({ XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe(
      "/xdg",
    );
    expect(getCindyConfigDir({}, "linux")).toBe(join(homedir(), ".config"));
    expect(getCindyConfigDir({}, "darwin")).toBe(
      join(homedir(), "Library", "Application Support"),
    );
  });

  it("covers both Cindy builds", () => {
    const configDir = makeTempDir("tokenarena-cindy-dirs-");

    expect(getCindySessionDirs(configDir)).toEqual([
      join(configDir, "Cindy", "pi-agent-home", "sessions"),
      join(configDir, "CindyGlobal", "pi-agent-home", "sessions"),
    ]);
  });
});

describe("CindyParser", () => {
  it("scans both builds, lists exactly the parsed files and keeps all five token categories", async () => {
    const configDir = makeTempDir("tokenarena-cindy-");
    const [cindySessions, globalSessions] = getCindySessionDirs(configDir);
    if (!cindySessions || !globalSessions)
      throw new Error("missing Cindy dirs");
    const cindyFile = join(cindySessions, "cindy.jsonl");
    const globalFile = join(globalSessions, "global.jsonl");

    writeSession(cindySessions, "cindy", [
      {
        type: "message",
        id: "cindy-five-tokens",
        timestamp: "2026-03-26T10:00:01Z",
        message: {
          role: "assistant",
          model: "cindy-model",
          usage: {
            inputTokens: 11,
            outputTokens: 17,
            thinkingTokens: 7,
            cache_read: 13,
            cache_write: 19,
          },
        },
      },
    ]);
    writeSession(globalSessions, "global", [assistantRow("global", 2)]);
    writeSession(join(cindySessions, "nested"), "ignored", [
      assistantRow("ignored-nested", 100),
    ]);
    writeFileSync(join(globalSessions, "ignored.txt"), "not a session");

    const parser = new CindyParser(configDir);
    const result = await parser.parse();

    expect(parser.tool).toEqual({
      id: "cindy",
      name: "Cindy",
      dataDir: configDir,
    });
    expect(parser.listSourceFiles()).toEqual(
      expect.arrayContaining([cindyFile, globalFile]),
    );
    expect(parser.listSourceFiles()).toHaveLength(2);
    expect(parser.isInstalled()).toBe(true);
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      source: "cindy",
      model: "cindy-model",
      project: "cindy-project",
      inputTokens: 13,
      outputTokens: 11,
      reasoningTokens: 7,
      cachedTokens: 13,
      cacheCreationTokens: 19,
      totalTokens: 63,
    });
  });

  it("deduplicates forked requests across Cindy and CindyGlobal", async () => {
    const configDir = makeTempDir("tokenarena-cindy-forks-");
    const [cindySessions, globalSessions] = getCindySessionDirs(configDir);
    if (!cindySessions || !globalSessions)
      throw new Error("missing Cindy dirs");
    const rows = [assistantRow("shared-request", 10)];
    writeSession(cindySessions, "original", rows);
    writeSession(globalSessions, "fork", rows);

    const result = await new CindyParser(configDir).parse();

    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({
      inputTokens: 10,
      outputTokens: 1,
      totalTokens: 11,
    });
  });

  it("returns empty results when both build directories are missing", async () => {
    const parser = new CindyParser(
      join(makeTempDir("tokenarena-cindy-missing-"), "missing"),
    );

    expect(parser.listSourceFiles()).toEqual([]);
    expect(parser.isInstalled()).toBe(false);
    await expect(parser.parse()).resolves.toEqual({
      buckets: [],
      sessions: [],
    });
  });
});
